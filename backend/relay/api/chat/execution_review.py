"""Lease one independent review through the existing tool-free report worker."""
from hashlib import sha256
import time
from typing import Any

from sqlalchemy import select, update

from ...automations.reporting import generated
from ...core.ids import new_relay_id, now_iso
from ...daemon_registry.scheduling import node_accepts_run, tool_free_runtimes
from ...persistence.engine import store_transaction
from ...persistence.events import relay_task_event
from ...persistence.reporting.outbox import enqueue, task_update_enabled
from ...persistence.reporting.store import change, locked, skip
from ...persistence.reporting.supervision import CHECK_SECONDS
from ...persistence.tables.reports import reports, supervision
from ...projects.manager import create_manager_conversation
from ...tasks.supervision import followup
from ...tasks.supervision.evidence import VERDICTS, review_evidence, review_prompt, verdict
from ...tasks.supervision.guidance import Checkpoint, at_checkpoint, publish_guidance

KIND = "execution_review"
MAX_REVIEWS = 3
REVIEW_INTERVAL = 300
REVIEW_WINDOW = 360


def _available(ctx: Any, point: Checkpoint) -> bool:
    node_id = point.run["nodeId"]
    node = ctx.registry.get(node_id)
    executor = point.project["botAgent"]["executorKind"]
    return bool(node and executor in tool_free_runtimes(node, discussion=False)
                and node_accepts_run(node, active_runs=ctx.daemon_store.list_active_runs(node_id),
                                     executor_kind=executor))


def _input(ctx: Any, point: Checkpoint) -> tuple[str, list[str], dict[str, Any] | None] | None:
    run_id = point.run.get("currentRunId")
    if not run_id:
        return None
    request = followup.latest(point.task, point.watch, point.session["id"])
    advice = request if followup.pending(point.task, request) else None
    notes = review_evidence(ctx.session_store.review_output_tail(
        point.session["id"], run_id, max_chars=16384, start=request["reviewFrom"] if request else 0,
    ))
    prompt = review_prompt(point.task, notes, advice["question"] if advice else None)
    return (prompt, notes, advice) if prompt else None


def _digest(prompt: str) -> str:
    return sha256(prompt.encode()).hexdigest()


def schedule_review(ctx: Any, row: dict[str, Any]) -> bool:
    def schedule(point: Checkpoint) -> bool:
        if not _available(ctx, point):
            return False
        source = _input(ctx, point)
        if not source:
            return False
        prompt, _, advice = source
        digest = _digest(prompt)
        now = time.time()
        watch = point.watch
        previous = point.conn.execute(select(reports.c.created, reports.c.details).where(
            reports.c.occurrence == watch["task"], reports.c.kind == KIND,
            reports.c.details["revision"].as_integer() == watch["revision"],
        ).order_by(reports.c.created.desc()).limit(MAX_REVIEWS)).all()
        if len(previous) >= MAX_REVIEWS:
            return False
        if any(item.details["digest"] == digest for item in previous):
            if advice and watch["phase"] != "milestone":
                # Leave an inconclusive follow-up open for fresh output without another nudge.
                point.conn.execute(update(supervision).where(supervision.c.task == watch["task"]).values(
                    due=now + CHECK_SECONDS,
                ))
                return True
            return False
        ready = previous[0].created + REVIEW_INTERVAL if previous else 0
        if advice:
            ready = max(ready, followup.ready_at(advice))
        if ready > now:
            if not advice:
                return False
            point.conn.execute(update(supervision).where(supervision.c.task == watch["task"]).values(due=ready))
            return True
        # The checkpoint remains recoverable if a worker disappears permanently.
        until = now + REVIEW_WINDOW
        point.conn.execute(update(supervision).where(supervision.c.task == watch["task"]).values(due=until))
        key = enqueue(point.conn, point.project, point.task, point.task, KIND, task_update=True)
        details = {
            "revision": watch["revision"], "command": point.run["currentCommandId"],
            "guidanceId": advice["id"] if advice else None,
            "projectVersion": point.project["version"], "digest": digest,
            "checkpoint": {"subscription": watch["subscription"], "sequence": watch["sequence"], "due": until},
        }
        point.conn.execute(update(reports).where(reports.c.id == key).values(details=details))
        return True

    return at_checkpoint(ctx, row, schedule)


def _finish(ctx: Any, point: Checkpoint, job: dict[str, Any], result: dict[str, Any],
            advice: dict[str, Any] | None) -> None:
    task, watch, conn = point.task, point.watch, point.conn
    finding = result.get("verdict", "uncertain")
    message = VERDICTS[finding]
    tokens = job["details"].get("usage", {}).get("total")
    ctx.task_store.append_event(task["id"], relay_task_event("task.activity", task["id"], {"activity": {
        "id": new_relay_id("act"), "createdAt": now_iso(), "message": "Project Bot · " + message,
        "botAgentId": watch["bot"], "reviewVerdict": finding, "reviewId": job["id"],
        **({"guidanceId": advice["id"]} if advice else {}),
        **({"reviewTokens": tokens} if type(tokens) is int and tokens >= 0 else {}),
        "revision": watch["revision"], **({"evidenceIndex": result["evidence"]} if "evidence" in result else {}),
    }}), execution_owner=task["executionOwner"])
    milestone = watch["phase"] == "milestone"
    reason = None
    if finding == "persisting" and advice:
        reason = advice["guidance"]
    elif finding == "scope_drift":
        reason = "scope_drift"
    elif finding == "uncertain" and not milestone and not advice:
        reason = "stalled"
    if not reason or not publish_guidance(ctx, point, reason, retry_of=advice):
        conn.execute(update(supervision).where(supervision.c.task == task["id"]).values(
            phase="tracking", advice=message, due=time.time() + CHECK_SECONDS,
        ))
        if milestone and task_update_enabled(point.project, task):
            enqueue(conn, point.project, task, task, "milestone", task_update=True,
                    watch={**watch, "phase": "tracking", "advice": message})
    details = {k: v for k, v in job["details"].items() if k != "prompt"}
    change(conn, job, state="delivered", due=None, lease=None, details={**details, "verdict": finding})


def prepare_review(ctx: Any, job: dict[str, Any], *, fallback: bool = False) -> str:
    """Revalidate both before queueing the Bot turn and before using its answer."""
    details = job["details"]
    row = {**details["checkpoint"], "task": job["occurrence"], "project": job["project"]}
    action = "stop"
    # A pending turn can run for minutes. Avoid hydrating Task history and taking
    # node and Project locks on each five-second poll.
    if "request" in details and time.time() < min(details["deadline"], row["due"]):
        status = ctx.daemon_store.get_run_request_delivery(details["request"])
        if status and status["status"] not in ("completed", "failed", "cancelled"):
            with store_transaction(ctx.task_store.engine) as conn:
                change(conn, job, due=time.time() + 5, lease=None)
            return "stop"

    def prepare(point: Checkpoint) -> bool:
        nonlocal action
        conn = point.conn
        if not locked(conn, job):
            return True
        if (point.project["version"] != details["projectVersion"] or point.watch["bot"] != job["bot"]
                or point.task["ownerUserId"] != job["owner"] or point.run["currentCommandId"] != details["command"]
                or point.watch["revision"] != details["revision"] or time.time() >= row["due"]):
            return False
        source = _input(ctx, point)
        if not source or _digest(source[0]) != details["digest"]:
            skip(conn, job, "Execution evidence changed")
            conn.execute(update(supervision).where(supervision.c.task == row["task"]).values(due=time.time() + 60))
            return True
        prompt, notes, advice = source
        if (advice["id"] if advice else None) != details.get("guidanceId"):
            return False
        if fallback or ("request" not in details and not _available(ctx, point)):
            _finish(ctx, point, job, {}, advice)
        elif "request" in details:
            output = None
            if time.time() < details["deadline"]:
                output = generated(ctx, job, parse=lambda answer: verdict(answer, notes, followup=advice is not None))
            result, details["usage"] = output or ({}, {})
            _finish(ctx, point, job, result, advice)
        else:
            if "generationThread" not in details:
                details["generationThread"] = create_manager_conversation(ctx, job["project"])["threadId"]
                change(conn, job, details=details)
            details["prompt"] = prompt
            action = "generate"
        return True

    try:
        valid = at_checkpoint(ctx, row, prepare)
    except KeyError:
        valid = False
    if not valid:
        with store_transaction(ctx.task_store.engine) as conn:
            if locked(conn, job):
                skip(conn, job, "Execution review superseded")
    return action
