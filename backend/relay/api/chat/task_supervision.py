"""Read execution evidence outside locks, then commit a fenced supervision decision."""
import time
from typing import Any

from loguru import logger
from sqlalchemy import select, update

from ...automations.reporting import clean
from ...core.user_preferences import UserLanguage
from ...notifications.rules import project_task_decision_rows
from ...persistence.engine import store_transaction
from ...persistence.notification.store import insert_notification_rows
from ...persistence.reporting.outbox import enqueue, notice_only, task_update_enabled, task_update_kind
from ...persistence.reporting.supervision import CHECK_SECONDS, WATCH, current
from ...persistence.tables.reports import supervision as inbox
from ...tasks.supervision.guidance import guide
from ...tasks.review import task_review
from .execution_review import schedule_review

QUESTION = "What milestone have you reached, what evidence supports it, and what is blocking the next step?"


def project_dependents(ctx: Any, task: dict[str, Any]) -> tuple[int, list[dict[str, Any]]]:
    """Count live edges and inspect up to 20 Tasks within the same owner and Project."""
    ids = ctx.task_store.task_dependents(task["id"])
    if not ids:
        return 0, []
    children = ctx.task_store.prerequisite_summaries(task["ownerUserId"], ids[:20])
    return len(ids), [child for child in children
                      if str(child.get("projectId")) == task["projectId"]
                      and str(child.get("ownerUserId")) == task["ownerUserId"]]


def impact(ctx: Any, task: dict[str, Any], *, language: UserLanguage = "en") -> str:
    """The scheduler alone starts assigned dependents after all prerequisites clear."""
    count, children = project_dependents(ctx, task)
    if not count:
        return ""
    waiting = ctx.task_store.open_prerequisites_for([str(child["id"]) for child in children])
    ready = []
    backlog = []
    for child in children:
        if waiting.get(str(child["id"])):
            continue
        if child["status"] in ("assigned", "queued"):
            ready.append(f'#{child.get("number")}')
        elif child["status"] == "backlog" and task["status"] == "done":
            backlog.append(f'#{child["number"]}')
    if language != "en":
        simplified = language == "zh-CN"
        message = f"有 {count} 项后续任务。" if simplified else f"有 {count} 項後續任務。"
        if ready:
            numbers = "、".join(ready)
            message += (f"{numbers} 的前置任务均已完成，仍按原规则调度和审批。" if simplified
                        else f"{numbers} 的前置任務均已完成，仍依原規則排程及審批。")
        if backlog:
            numbers = "、".join(backlog)
            message += (f"{numbers} 的前置任务均已完成。请核对分工，决定是否启动。" if simplified
                        else f"{numbers} 的前置任務均已完成。請核對分工，決定是否啟動。")
        return message
    message = f"{count} dependent Task(s)."
    if ready:
        message += " Prerequisites clear for " + ", ".join(ready) + ". Normal dispatch and approval rules apply."
    if backlog:
        message += " Prerequisites clear for " + ", ".join(backlog) + ". Review the assignments and decide whether to start."
    return message


_REVIEW = {
    "en": {
        "not_recorded": "Verification has not been recorded.", "pending": "Verification is pending.",
        "passed": "Verification passed.", "failed": "Verification failed.", "error": "Verification encountered an error.",
        "no_reports": "No execution report. Request one before relying on the result.",
        "report_evidence": "Ask for the missing verification evidence.",
        "expected_artifacts": "Request the missing deliverables.",
        "unresolved": "Check unresolved items and failed checks before relying on the result.",
        "review": "Owner review is pending.",
    },
    "zh-CN": {
        "not_recorded": "尚未验证。", "pending": "等待验证。", "error": "验证出错。",
        "passed": "验证通过。", "failed": "验证未通过。",
        "no_reports": "缺少执行报告，请先向智能体索取。", "report_evidence": "请补齐验证证据。",
        "expected_artifacts": "请索取缺少的交付物。", "unresolved": "请核对未解决的问题和失败的检查。",
        "review": "等待你验收。",
    },
    "zh-TW": {
        "not_recorded": "尚未驗證。", "pending": "等待驗證。", "error": "驗證出錯。",
        "passed": "驗證通過。", "failed": "驗證未通過。",
        "no_reports": "缺少執行報告，請先向智能體索取。", "report_evidence": "請補齊驗證證據。",
        "expected_artifacts": "請索取缺少的交付物。", "unresolved": "請核對未解決的問題和失敗的檢查。",
        "review": "等待你驗收。",
    },
}


def review(ctx: Any, task: dict[str, Any], *, language: UserLanguage = "en") -> str:
    status = task["status"]
    if status in ("review", "done"):
        brief = task_review(ctx, task)
        text = _REVIEW[language]
        verification = brief["verification"]
        parts = [text.get(verification, text["not_recorded"])]
        gaps = {gap["kind"] for gap in brief["missingEvidence"]}
        if not brief["reports"]:
            gaps.add("no_reports")
        parts.extend(text[key] for key in ("no_reports", "report_evidence", "expected_artifacts") if key in gaps)
        if brief["unresolvedItems"] or verification in ("error", "failed"):
            parts.append(text["unresolved"])
        if status == "review":
            parts.append(text["review"])
        advice = (" " if language == "en" else "").join(parts)
    elif status == "waiting_for_human":
        advice = "Answer the pending question in its original Thread."
    else:
        advice = "Check the blocker before retrying. Consider reassignment if the assigned Agent is unavailable."
    return " ".join(filter(None, (advice, impact(ctx, task, language=language))))


def assess(ctx: Any, task: dict[str, Any], watch: dict[str, Any]) -> tuple[str, str, str | None]:
    if task["status"] not in WATCH:
        advice = review(ctx, task)
        if (task["status"] in ("done", "review") and task.get("executionOwner")
                and task.get("lastRoundExecutionOwner") == task["executionOwner"]):
            # Keep the Agent's account separate from Relay's verification findings.
            report = clean((task.get("lastRoundResult") or {}).get("note"), 500)
            if report:
                advice = f"{advice} Agent report: {report}"
        return task["status"], advice, None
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
        if code in ("agent_offline", "project_computer_offline"):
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
            reason = (task.get("milestone") or {}).get("signal") if watch["phase"] == "milestone" else None
            if phase == "awaiting_progress" and not watch["question"]:
                reason = "stalled"
            if (project.get("taskRecoveryMode") != "notify" and task["status"] == "running"
                    and (reason == "stalled" or (not reason and watch["phase"] == "milestone"))
                    and schedule_review(ctx, dict(row))):
                continue
            if reason and project.get("taskRecoveryMode") != "notify" and guide(ctx, dict(row), reason):
                continue
            if notice_only(project, task_update_kind(task) or phase) or (
                phase in ("offline", "unconfirmed") and notice_only(project, "delayed")
            ):
                advice = ""
            due = now + CHECK_SECONDS if task["status"] in WATCH else None
            with store_transaction(engine) as conn:
                if not conn.execute(update(inbox).where(fence).values(
                        phase=phase, due=due, advice=advice, question=question)).rowcount:
                    continue
                if phase != watch["phase"] and phase in ("offline", "unconfirmed") and project.get("botAgent"):
                    insert_notification_rows(conn, project_task_decision_rows(task, watch["bot"], watch["sequence"]))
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
