"""Handle one Project Task failure under the same locks as owner recovery."""
from contextlib import ExitStack
from typing import Any

from ...agents.location import agent_placed_on_computer
from ...automations.reporting import clean
from ...collaboration.policy import select_handoff_target
from ...collaboration.workflow.events import active_workflow_run, bot_retry_allowed
from ...core.ids import new_relay_id, now_iso
from ...core.project_roles import private_bot, project_member_ids
from ...daemon_registry.workflow.command import isolated_retry_command
from ...daemon_registry.workflow.requests import (
    workflow_binding, workflow_gate_lock_key, workflow_node_ids, workflow_request_id,
)
from ...persistence.events import relay_task_event
from ...persistence.reporting.outbox import task_bot_active, task_update_kind
from ...persistence.reporting.recovery import retry_used, superseded
from ...persistence.reporting.store import change, locked, skip
from ...persistence.resource_lock import resource_transaction
from ...persistence.task.rules import compact_task_writes
from ...security.user_handles import user_record
from ...tasks.review import task_review

_STEP_CAUSES = {
    "workflow_execution_failed": "The Agent run failed. Check for partial work before retrying.",
    "workflow_outputs_required": "A required output is missing. Check the named outputs and retry this step.",
    "workflow_evidence_required": "Request concrete evidence from the Agent before retrying this step.",
    "workflow_verification_failed": "Verification failed. Send the check findings to the implementing Agent, then retry the check.",
    "workflow_loop_limit_reached": "The review limit was reached. Resolve the findings before retrying.",
    "workflow_review_changes_requested": "Review requested changes. Rerun the affected steps with the review findings.",
    "workflow_result_missing": "The completion report is missing. Inspect existing work before retrying this step.",
    "workflow_result_incomplete": "The report was incomplete. Check existing work and retry with a shorter report.",
}


def _dependents(ctx: Any, task: dict[str, Any]) -> str:
    ids = ctx.task_store.task_dependents(task["id"])[:20]
    if not ids:
        return ""
    numbers = [f'#{child["number"]}' for child in ctx.task_store.prerequisite_summaries(task["ownerUserId"], ids)
               if str(child["projectId"]) == task["projectId"] and child.get("number")
               and child["status"] != "cancelled"]
    return " Waiting on this Task: " + ", ".join(numbers) + "." if numbers else ""


def _alternative(ctx: Any, task: dict[str, Any], project: dict[str, Any]) -> str:
    source_id = task.get("assignedAgentId")
    if not source_id or task.get("assignedWorkflowId") or task.get("assignedTeamId"):
        return ""
    source = ctx.agent_store.get_agent(source_id)
    if not source or source.get("supervisorUserId") != project["ownerUserId"]:
        return ""
    members = project_member_ids(project) - {source_id, project["botAgentId"]}
    candidates = [
        {**agent, "role": agent.get("defaultRole")}
        for agent in ctx.agent_store.get_agents_by_ids(sorted(members))
        if agent.get("enabled") and agent.get("supervisorUserId") == project["ownerUserId"]
        and agent_placed_on_computer(agent["id"], project["computerId"], node_ids=set(),
                                     placement_store=ctx.agent_placement_store)
    ]
    target = select_handoff_target({**source, "role": source.get("defaultRole")}, candidates)
    name = clean((target or {}).get("displayName"), 64)
    return f" Consider reassigning this Task to {name}." if name else ""


def _advice(task: dict[str, Any], run: dict[str, Any] | None) -> str:
    if run:
        index = run["currentIndex"]
        step = run["assignments"][index]
        blocked = [str(i + 1) for i, item in enumerate(run["assignments"])
                   if run.get("parallelSteps", {}).get(item["workflowStepId"]) == "blocked"]
        if len(blocked) > 1:
            return f"Steps {', '.join(blocked)} are blocked. Review their results and retry the affected steps individually."
        result: dict[str, Any] = next((item for item in reversed(run.get("attemptResults", []))
                       if item["assignmentId"] == step["assignmentId"]), {})
        cause = _STEP_CAUSES.get(result.get("reason", ""), "Review the failure in the Thread before retrying this step.")
        return f'Step {index + 1} of {len(run["assignments"])}. {cause}'
    if task["status"] == "waiting_for_human":
        wait = task.get("waitingRequest") or {}
        if wait.get("kind") == "approval":
            return "Owner approval is required. Review the request in the original Thread."
        if wait.get("kind") == "budget":
            return "The execution budget is exhausted. Review progress before authorizing more work."
        question = clean(wait.get("inputQuestion"), 240)
        return f"Answer in the original Thread. {question}" if question else "Review the pending request in the original Thread."
    attention = task.get("attention") or {}
    if attention.get("source") == "dispatch":
        if attention.get("code") in ("agent_offline", "configuration_pending", "agent_disabled", "agent_not_found"):
            return "The assigned Agent is unavailable. Check its Computer or choose another enabled Project Agent before retrying."
        return "Relay could not start this Task. Check its assignment, access and Computer before retrying."
    if attention.get("code") == "workflow_blocked":
        return "Check the blocked Workflow in its original Thread. Retry only the affected step."
    return "Execution failed. Check the Thread for partial work and confirm the run stopped before you retry or reassign."


def _retry_dispatch(ctx: Any, task: dict[str, Any]) -> bool:
    attention = task.get("attention") or {}
    outcome = task.get("dispatchOutcome") or {}
    if (task["status"] != "blocked" or task.get("blockedFromStatus") not in ("assigned", "queued")
            or attention.get("source") != "dispatch" or attention.get("code") not in ("agent_offline", "configuration_pending")
            or outcome.get("state") != "rejected" or outcome.get("code") != attention["code"]
            or task.get("executionOwner") or task.get("linkedSessionIds") or task.get("dispatchClaim")
            or task.get("dispatchRetry") or ctx.daemon_store.active_run_request_for_task(task["id"])
            or ctx.task_store.open_prerequisites_for([task["id"]]).get(task["id"])):
        return False
    ctx.task_store.update_task(task["id"], {"status": "assigned"})
    ctx.task_store.record_dispatch_outcome(task["id"], "queued", code="project_bot_retry",
                                           message="Project Bot queued one retry.")
    return True


def _workflow(task: dict[str, Any], session: dict[str, Any]) -> dict[str, Any] | None:
    if (not session or session.get("archived") or session["id"] not in task.get("linkedSessionIds", [])
            or session.get("projectId") != task["projectId"] or session.get("ownerUserId") != task["ownerUserId"]
            or session.get("deletionRequestedAt") or session.get("status") in ("cancelled", "completed", "failed")):
        return None
    run = active_workflow_run(session)
    if (run and run.get("taskId") == task["id"] and run["status"] == "blocked" and run["workflowRunId"] == session.get("activeWorkflowRunId")
            and workflow_request_id(run) == (task.get("executionOwner") or {}).get("requestId")):
        return run
    return None


def _intervene(ctx: Any, conn: Any, task: dict[str, Any], job: dict[str, Any],
               session: dict[str, Any], autonomous: bool) -> tuple[str, bool]:
    run = _workflow(task, session)
    if task["status"] == "waiting_for_human" and session.get("workflowRuns"):
        pending = active_workflow_run(session)
        if pending and pending.get("taskId") == task["id"] and pending["status"] == "awaiting_approval":
            return f'Workflow step {pending["currentIndex"] + 1} needs your approval in the original Thread.', False
    if task.get("verificationCheck") and task["status"] == "waiting_for_human":
        result = task_review(ctx, task)["verification"]
        if result == "failed":
            return "Verification failed after repair. Review the check findings with the implementing Agent.", False
        if result == "error":
            return "The required check could not run. Fix the check environment before retrying.", False
    advice = _advice(task, run)
    if not autonomous or task["status"] == "waiting_for_human":
        return advice, False
    if retry_used(conn, task["id"]):
        return "Automatic retry limit reached. " + advice, False
    if not run:
        if _retry_dispatch(ctx, task):
            return "The Agent was unavailable before execution. Queued one retry through the Task scheduler.", True
        return advice, False
    binding = workflow_binding(run)
    if (not bot_retry_allowed(run, binding["assignmentId"]) or session.get("permissionRequests")
            or ctx.task_store.open_prerequisites_for([task["id"]]).get(task["id"])):
        return advice, False
    result = next(item for item in reversed(run["attemptResults"]) if item["assignmentId"] == binding["assignmentId"])
    record = ctx.daemon_store.get_command(result["commandId"])
    command = (record or {}).get("command", {})
    if (command.get("sessionId") != session["id"] or command.get("assignmentId") != binding["assignmentId"]
            or command.get("runId") != result["runId"] or not isolated_retry_command(command)
            or task.get("permissionMode") == "yolo" or session.get("permissionDecisions")):
        return "Review the step’s permissions before retrying. " + advice, False
    if any(item.get("status") == "running" and item.get("assignmentId") == binding["assignmentId"]
           for item in session.get("agentRuns", [])):
        return advice, False
    binding["expectedRevision"] = binding.pop("revision")
    decision = {**binding, "kind": "retry", "actorBotId": job["bot"]}
    try:
        with conn.begin_nested():
            updated = ctx.registry.decide_workflow_recovery(session["id"], decision)
            if updated["workflowRuns"][-1]["status"] == "blocked":
                raise ValueError("workflow_retry_not_admitted")
    except (KeyError, ValueError):
        return "Relay could not admit a retry. " + advice, False
    return f'Queued one retry of isolated step {run["currentIndex"] + 1}. Successful steps are preserved.', True


def recover(ctx: Any, job: dict[str, Any]) -> bool:
    """Commit an intervention, its budget receipt and the report checkpoint atomically."""
    details = job["details"]
    trigger = details["recovery"]
    sid = trigger["session"]
    with ExitStack() as stack, compact_task_writes():
        session = {}
        if sid:
            try:
                session = ctx.session_store.get_session_header(sid)
            except KeyError:
                sid = None
        if sid and session.get("workflowRuns"):
            stack.enter_context(ctx.registry.dispatch_lock)
            stack.enter_context(ctx.registry.dispatch_scope(workflow_node_ids(session)))
        key = workflow_gate_lock_key(sid) if sid else "task-recovery:" + job["occurrence"]
        conn = stack.enter_context(resource_transaction(ctx.task_store.engine, key))
        if sid and session.get("workflowRuns"):
            stack.enter_context(ctx.session_store.mutation_scope(sid))
            session = ctx.session_store.get_session_header(sid)
        project = ctx.project_store.get_project(job["project"], for_update=True)
        task = ctx.task_store.get_task_record(job["occurrence"], for_update=True)
        if not locked(conn, job):
            return False
        if (not project or not task_bot_active(project, task) or not private_bot(project, job["bot"])
                or project["ownerUserId"] != job["owner"] or not user_record(ctx.auth_store, job["owner"])
                or task_update_kind(task) != job["kind"] or superseded(conn, task["id"], trigger["sequence"])
                or project.get("taskRecoveryMode", "assisted") != trigger["mode"]):
            skip(conn, job, "Recovery superseded")
            return False
        autonomous = trigger["mode"] == "autonomous" and trigger["projectVersion"] == project["version"]
        advice, retried = _intervene(ctx, conn, task, job, session, autonomous)
        if not retried and job["kind"] in ("failed", "blocked") and not task.get("verificationCheck"):
            advice += _alternative(ctx, task, project)
        advice += _dependents(ctx, task)
        activity = {
            "id": new_relay_id("act"), "createdAt": now_iso(), "message": "Project Bot · " + advice,
            "botAgentId": job["bot"], "recoveryAction": "retry" if retried else "suggest",
            **({"sessionId": sid} if sid in task.get("linkedSessionIds", []) else {}),
        }
        updated = ctx.task_store.append_event(
            task["id"], relay_task_event("task.activity", task["id"], {"activity": activity}),
        )
        if not trigger["notify"] or not project.get("taskUpdatesEnabled"):
            skip(conn, job, "Private Task updates disabled")
            return False
        recorded = {**details, "recoverySequence": updated["eventCount"], "advice": advice, "retried": retried}
        change(conn, job, details=recorded)
    job["details"] = recorded
    return True
