"""Read execution evidence outside locks, then commit a fenced supervision decision."""
import time
from typing import Any

from loguru import logger
from sqlalchemy import select, update

from ...automations.reporting import clean
from ...persistence.engine import store_transaction
from ...persistence.reporting.outbox import enqueue, task_update_enabled
from ...persistence.reporting.supervision import CHECK_SECONDS, WATCH, current
from ...persistence.tables.reports import supervision as inbox
from ...tasks.review import task_review

QUESTION = "What milestone have you reached, what evidence supports it, and what is blocking the next step?"


def impact(ctx: Any, task: dict[str, Any]) -> str:
    """The scheduler alone starts assigned dependents after all prerequisites clear."""
    ids = ctx.task_store.task_dependents(task["id"])
    if not ids:
        return ""
    waiting = ctx.task_store.open_prerequisites_for(ids[:20])
    ready = []
    for child in ctx.task_store.prerequisite_summaries(task["ownerUserId"], ids[:20]):
        key = str(child["id"])
        if (str(child.get("projectId")) == task["projectId"] and str(child.get("ownerUserId")) == task["ownerUserId"]
                and child["status"] in ("assigned", "queued") and not waiting.get(key)):
            ready.append(f'#{child.get("number")}')
    message = f"{len(ids)} dependent Task(s)."
    if ready:
        message += " Prerequisites clear for " + ", ".join(ready) + ". Normal dispatch and approval rules apply."
    return message


def review(ctx: Any, task: dict[str, Any]) -> str:
    status = task["status"]
    if status in ("review", "done"):
        brief = task_review(ctx, task)
        advice = f'Verification: {brief["verification"]}.'
        if brief["missingEvidence"] or brief["unresolvedItems"] or brief["verification"] == "failed":
            advice += " Request clarification on missing evidence or unresolved items before relying on the result."
        if status == "review":
            advice += " Owner review is pending."
    elif status == "waiting_for_human":
        advice = "Answer the pending question in its original Thread."
    else:
        advice = "Check the blocker before retrying. Consider reassignment if the assigned Agent is unavailable."
    return " ".join(filter(None, (advice, impact(ctx, task))))


def assess(ctx: Any, task: dict[str, Any], watch: dict[str, Any]) -> tuple[str, str, str | None]:
    if task["status"] not in WATCH:
        return task["status"], review(ctx, task), None
    if watch["phase"] in ("milestone", "round"):
        note = (task.get("milestone") or {}).get("summary") if watch["phase"] == "milestone" else (
            task.get("lastRoundResult") or {}).get("note")
        return "tracking", clean(note, 500) or "Progress recorded.", None
    if ctx.task_store.open_prerequisites_for([task["id"]]).get(task["id"]):
        return "prerequisites", "Waiting for prerequisite Tasks.", None
    request = ctx.daemon_store.active_run_request_for_task(task["id"])
    if not request:
        if task["status"] == "running" or watch["phase"] == "reserved":
            return "unconfirmed", "Check execution ownership before attempting recovery.", None
        code = (task.get("dispatchOutcome") or {}).get("code")
        if code == "agent_offline":
            return "offline", "Check the assigned Computer before retrying or reassigning.", None
        return "queued", "Waiting for scheduling or available capacity.", None
    owner = task.get("executionOwner") or {}
    if request["id"] != owner.get("requestId") and request.get("parentRequestId") != owner.get("requestId"):
        return "unconfirmed", "Check which execution owns the Task before attempting recovery.", None
    session = ctx.session_store.get_session_header(request["sessionId"])
    if session.get("projectId") != task["projectId"] or session.get("ownerUserId") != task["ownerUserId"]:
        return "unconfirmed", "Check execution ownership before attempting recovery.", None
    state = ctx.execution_lifecycle.status(session)
    if session.get("permissionRequests") or state.get("blockingReason") == "workflow_waiting_for_human":
        return "approval", "Waiting for your input in the Task Thread.", None
    if state.get("computerOnline") is False:
        return "offline", "Check the Computer connection before attempting recovery.", None
    if state["phase"] in ("unresponsive", "recovery_required"):
        return "unconfirmed", "Check the original execution before retrying or reassigning.", None
    if state["phase"] == "running" and state.get("executionConfirmed"):
        return "awaiting_progress", "Execution is live. A milestone request is available to the Agent.", watch["question"] or QUESTION
    return state["phase"], "Monitoring the existing execution.", None


def report_current(conn: Any, project: dict[str, Any], task: dict[str, Any], job: dict[str, Any]) -> bool:
    details = job["details"]
    if "subscription" not in details:
        return True
    watch = current(conn, task, project)
    return bool(watch and watch["subscription"] == details["subscription"] and watch["sequence"] == details["sequence"]
                and (job["kind"] != "delayed" or watch["phase"] == details["phase"]))


def reconcile(ctx: Any) -> None:
    engine = ctx.task_store.engine
    now = time.time()
    with store_transaction(engine) as conn:
        batch = conn.execute(select(inbox).where(inbox.c.due <= now)
                             .order_by(inbox.c.due, inbox.c.task).limit(24)).mappings().all()
    for row in batch:
        fence = ((inbox.c.task == row["task"]) & (inbox.c.subscription == row["subscription"])
                 & (inbox.c.sequence == row["sequence"]) & (inbox.c.due == row["due"]))
        try:
            task = ctx.task_store.get_task_record(row["task"])
            project = ctx.project_store.get_project(row["project"])
            with store_transaction(engine) as conn:
                watch = current(conn, task, project) if project else None
            if not watch or not project:
                with store_transaction(engine) as conn:
                    conn.execute(update(inbox).where(fence).values(due=now + CHECK_SECONDS))
                continue
            phase, advice, question = assess(ctx, task, watch)
            due = now + CHECK_SECONDS if task["status"] in WATCH else None
            with store_transaction(engine) as conn:
                if not conn.execute(update(inbox).where(fence).values(
                        phase=phase, due=due, advice=advice, question=question)).rowcount:
                    continue
                # Ordinary terminal transitions already have a private report.
                kind = watch["phase"] if phase == "tracking" else "delayed"
                if (phase != watch["phase"] and phase in ("tracking", "offline", "unconfirmed", "approval", "awaiting_progress")
                        and task_update_enabled(project, task)):
                    enqueue(conn, project, task, task, kind, task_update=True,
                            watch={**watch, "phase": phase, "advice": advice})
        except Exception:  # noqa: BLE001 - isolate a failed read and reschedule its checkpoint
            logger.warning("Could not reconcile supervised Task {}", row["task"])
            with store_transaction(engine) as conn:
                conn.execute(update(inbox).where(fence).values(due=now + 60))
