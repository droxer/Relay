"""Publish and account for advice separately from the owner's Thread queue."""
from collections.abc import Callable
from dataclasses import dataclass
import time
from typing import Any

from sqlalchemy import update

from ...collaboration.live_queue import LIVE_ANSWER_SECONDS, live_target
from ...core.ids import new_database_id, new_relay_id, now_iso
from ...daemon_registry.dispatch.guidance import allowed, question_for
from ...notifications.rules import project_task_decision_rows
from ...persistence.engine import store_transaction
from ...persistence.events import relay_task_event
from ...persistence.notification.store import insert_notification_rows
from ...persistence.reporting.outbox import enqueue, task_update_enabled
from ...persistence.reporting.supervision import current
from ...persistence.tables.reports import supervision
from ..execution import request_execution_owner
from .evidence import goal_digest
from .policy import decision


def activity(task_id: str, request: dict[str, Any], state: str, text: str) -> dict[str, Any]:
    return relay_task_event("task.activity", task_id, {"activity": {
        "id": new_relay_id("act"), "createdAt": now_iso(), "message": text,
        "botAgentId": request["botAgentId"], "guidanceState": state, "guidanceId": request["id"], "revision": request["revision"],
    }})


def _nudge(ctx: Any, session: dict[str, Any], run: dict[str, Any], request: dict[str, Any]) -> None:
    target = live_target(ctx, session, {"addressAgentIds": [request["agentId"]]})
    # ACP interrupt and follow-up adapters can cancel or extend the current turn.
    if (not target or target["agent"] not in ("codex", "pi") or target["nodeId"] != run["nodeId"]
            or target.get("commandId") != run["currentCommandId"]):
        return
    ctx.registry.enqueue(target["nodeId"], {
        "id": new_database_id(), "type": "run.steer", "messageId": request["id"],
        **{key: target[key] for key in ("commandId", "sessionId", "runId", "agent", "logicalAgentId")},
        "text": "Project Bot checkpoint. Read relay_task_progress now if available. "
                "Check any advice against the Task and report the outcome. This grants no permission.",
        "reportUnknownDelivery": True, "_guidanceTaskId": request["taskId"],
        "_guidanceSubscription": request["subscriptionId"], "_guidanceSequence": request["sequence"],
        "_guidanceExpires": time.time() + LIVE_ANSWER_SECONDS,
    })


@dataclass(frozen=True)
class Checkpoint:
    conn: Any
    task: dict[str, Any]
    project: dict[str, Any]
    watch: dict[str, Any]
    session: dict[str, Any]
    run: dict[str, Any]


def at_checkpoint(ctx: Any, row: dict[str, Any], apply: Callable[[Checkpoint], bool]) -> bool:
    """Win the same checkpoint as reconciliation, or leave normal supervision intact."""
    run = ctx.daemon_store.active_run_request_for_task(row["task"])
    if not run or run["status"] != "running" or not run.get("currentCommandId"):
        return False
    # Acquire the node lock before taking database locks, as in live receipt handling.
    with (ctx.registry.dispatch_lock, ctx.registry.dispatch_scope([run["nodeId"]]),
          ctx.project_store.manager_transaction(row["project"]) as project,
          store_transaction(ctx.task_store.engine) as conn,
          ctx.task_store.task_write_scope(row["task"]) as task):
        watch = current(conn, task, project, lock=True) if project else None
        worker = task.get("assignedAgentId")
        if (not watch or any(row[k] != watch[k] for k in ("subscription", "sequence", "due"))
                or watch["question"] or task["status"] != "running" or not worker
                or not allowed(ctx.registry, task, project, watch["bot"], worker)):
            return False
        # After escalation leave this execution to its owner, including future stall checks.
        if any(a.get("guidanceState") == "escalated" and a.get("revision") == watch["revision"]
               and a.get("botAgentId") == watch["bot"] for a in task["activity"]):
            return False
        delivery = ctx.daemon_store.get_run_request_delivery(run["id"])
        if (not delivery or delivery["status"] != "running" or request_execution_owner(run) != task.get("executionOwner")
                or delivery.get("currentCommandId") != run["currentCommandId"]):
            return False
        record = ctx.daemon_store.get_command(run["currentCommandId"])
        if not record or record["status"] != "dispatched" or record["command"].get("logicalAgentId") != worker:
            return False
        session = ctx.session_store.get_session_header(run["sessionId"])
        if (session.get("ownerUserId") != task["ownerUserId"] or session.get("projectId") != project["id"]
                or session.get("archived") or session.get("deletionRequestedAt") or session.get("permissionRequests")):
            return False
        state = ctx.execution_lifecycle.status(session)
        if state["phase"] != "running" or not state.get("executionConfirmed") or state.get("computerOnline") is False:
            return False
        return apply(Checkpoint(conn, task, project, watch, session, run))


def guide(ctx: Any, row: dict[str, Any], reason: str) -> bool:
    return at_checkpoint(ctx, row, lambda point: publish_guidance(ctx, point, reason))


def publish_guidance(ctx: Any, point: Checkpoint, reason: str, *, retry_of: dict[str, Any] | None = None) -> bool:
    conn, task, project = point.conn, point.task, point.project
    watch, session, run = point.watch, point.session, point.run
    worker = task["assignedAgentId"]
    events = [e for e in task["events"] if e.get("revision") == watch["revision"]
              and e["type"] in ("task.progress_requested", "task.progress")]
    action = decision(events, time.time())
    latest = next((e for e in reversed(events) if e.get("guidance")), None)
    if latest and latest.get("retryOf") and (retry_of or reason == "unresolved"):
        action = "escalate"
    if action == "cooldown" and watch["phase"] == "milestone":
        # Keep the signal unless a newer milestone supersedes it.
        conn.execute(update(supervision).where(supervision.c.task == task["id"]).values(due=time.time() + 60))
        return True
    if action == "escalate":
        request = next(e for e in reversed(events) if e.get("guidance"))
        if not any(a.get("guidanceId") == request["id"] and a.get("guidanceState") == "escalated"
                   for a in task["activity"]):
            insert_notification_rows(conn, project_task_decision_rows(
                task, watch["bot"], watch["sequence"], session=session,
            ))
            ctx.task_store.append_event(task["id"], activity(
                task["id"], request, "escalated", "Project Bot · Two suggestions did not resolve the issue. Owner notified.",
            ), execution_owner=task["executionOwner"])
    if action != "guide" or sum(e["type"] == "task.progress_requested" for e in events) >= 10:
        return False
    request = relay_task_event("task.progress_requested", task["id"], {
        "botAgentId": watch["bot"], "subscriptionId": watch["subscription"], "agentId": worker,
        "question": question_for(reason, retry=retry_of is not None),
        "reviewFrom": session["eventCount"], "reviewSession": session["id"], "goalDigest": goal_digest(task),
        **({"retryOf": retry_of["id"]} if retry_of else {}),
        "requestId": new_database_id(), "revision": watch["revision"], "guidance": reason,
    })
    ctx.task_store.append_events(task["id"], [
        request, activity(task["id"], request, "requested", "Project Bot · " + request["question"]),
    ], execution_owner=task["executionOwner"])
    pending = current(conn, task, project)
    if not pending or pending["question"] != request["question"]:
        return False
    if task_update_enabled(project, task):
        kind = "milestone" if watch["phase"] == "milestone" else "delayed"
        enqueue(conn, project, task, task, kind, task_update=True,
                watch={**pending, "advice": request["question"]})
    _nudge(ctx, session, run, {**request, "sequence": pending["sequence"]})
    return True


def settle_guidance(ctx: Any, command: dict[str, Any], outcome: str) -> None:
    task_id = command["_guidanceTaskId"]
    try:
        with ctx.task_store.task_write_scope(task_id) as task:
            request = next((e for e in reversed(task["events"]) if e["id"] == command["messageId"]
                            and e.get("guidance")), None)
            if (not request or task.get("deletedAt") or request["subscriptionId"] != (task.get("supervision") or {}).get("id")
                    or request["revision"] != (task.get("executionOwner") or {}).get("revision")):
                return
            ctx.task_store.append_event(task_id, activity(task_id, request, outcome,
                f"Project Bot · Live checkpoint reminder delivery: {outcome}."), execution_owner=task["executionOwner"])
    except KeyError:
        return
