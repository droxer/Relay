"""Drain Automation reports without holding a database lock over provider I/O."""
import asyncio
from contextlib import suppress
import time
from typing import Any

from loguru import logger

from ...automations.reporting import evidence, generated, prompt, render
from ...chat.report_delivery import send
from ...collaboration.errors import CollaborationError
from ...collaboration.models import MessageIntent
from ...collaboration.service import CollaborationConductor
from ...core.computer_identity import computer_id
from ...persistence.engine import store_transaction
from ...persistence.events import relay_event
from ...persistence.reporting.outbox import active, notice_only, task_update_enabled, task_update_kind
from ...persistence.reporting.recovery import superseded
from ...persistence.reporting.store import ReportStore, change, discussion, incident, locked, mark, preceding, skip
from ...projects.manager_reads import project_task_page
from ...projects.manager import create_manager_conversation
from ...security.user_handles import user_record
from .execution_review import KIND as EXECUTION_REVIEW, prepare_review
from .task_recovery import recover
from .task_supervision import reconcile, report_current, review
from .project_bots import active_conversation, authorized, conversation, conversation_key

def owned(ctx: Any, job: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]] | None:
    project = ctx.project_store.get_project(job["project"])
    if job["kind"] == "test":
        if (not project or project.get("ownerUserId") != job["owner"] or project.get("botAgentId") != job["bot"]
                or not project.get("automationReportsEnabled", True) or not project.get("enabled") or project.get("archivedAt")):
            return None
        return project, {"title": "Automation notifications"}, {}
    try:
        routine = ctx.task_store.get_task_record(job["routine"])
        task = ctx.task_store.get_task_record(job["occurrence"])
    except KeyError:
        return None
    if job["details"].get("taskUpdate"):
        if not project:
            return None
        with store_transaction(ctx.task_store.engine) as conn:
            if sequence := job["details"].get("recoverySequence"):
                if superseded(conn, task["id"], sequence, notice=True):
                    return None
            elif not report_current(conn, project, task, job):
                return None
        kind = job["kind"]
        if kind in ("milestone", "round", "delayed", "review"):
            if "subscription" not in job["details"]:
                return None
        elif not job["details"].get("retried") and task_update_kind(task) != kind:
            return None
        if (not task_update_enabled(project, task) or project["botAgentId"] != job["bot"]
                or project["ownerUserId"] != job["owner"]
                or job["details"].get("question") != (task.get("waitingRequest") or {}).get("questionId")
                or not user_record(ctx.auth_store, job["owner"])):
            return None
        return project, task, task
    if (not project or not active(project, routine) or project["botAgentId"] != job["bot"]
            or task.get("deletedAt") or task.get("projectId") != project["id"] or not routine.get("isRoutine")
            or routine["ownerUserId"] != job["owner"] or task.get("ownerUserId") != job["owner"]
            or not user_record(ctx.auth_store, job["owner"])):
        return None
    if not (routine.get("routineReporting") or {}).get("enabled"):
        return None
    if job["kind"] == "attention" and (task.get("status") != "waiting_for_human"
            or job["details"].get("question") != (task.get("waitingRequest") or {}).get("questionId")):
        return None
    if job["kind"] == "review" and task["status"] != "review":
        return None
    return project, routine, task


def publish(ctx: Any, job: dict[str, Any], thread: str, body: str) -> None:
    ctx.session_store.append_event(thread, relay_event("automation.report", thread, {
        "text": body, "reportId": job["id"], "occurrenceId": job["occurrence"],
    }), hydrate_events=False)


class ReportWorker:
    interval_seconds = 5

    def __init__(self, ctx: Any):
        self.ctx = ctx
        self.engine = ctx.task_store.engine
        self.store = ReportStore(self.engine)
        self.loop: asyncio.Task[None] | None = None

    def start(self) -> None:
        if self.loop and not self.loop.done():
            return
        self.loop = asyncio.create_task(self.run(), name="automation-reports")

    async def stop(self) -> None:
        if self.loop:
            self.loop.cancel()
            with suppress(asyncio.CancelledError):
                await self.loop
            self.loop = None

    async def run(self) -> None:
        while True:
            try:
                await self.tick()
            except Exception:  # noqa: BLE001 - leave leases recoverable on transient storage errors
                logger.warning("Automation reporting tick failed")
            await asyncio.sleep(self.interval_seconds)

    async def tick(self) -> None:
        await asyncio.to_thread(reconcile, self.ctx)
        for _ in range(12):
            job = await asyncio.to_thread(self.store.take)
            if not job:
                return
            try:
                await self.process(job)
            except Exception:  # noqa: BLE001 - isolate malformed jobs without logging private content
                logger.warning("Could not process Automation report {}", job["id"])
                await asyncio.to_thread(self.store.failed, job)

    async def process(self, job: dict[str, Any]) -> None:
        if job["details"].get("recovery") and not job["details"].get("recoverySequence"):
            if not await asyncio.to_thread(recover, self.ctx, job):
                return
        if not job["body"]:
            action = await asyncio.to_thread(self.prepare, job)
            if action == "generate":
                details = job["details"]
                prompt = details.pop("prompt") if job["kind"] == EXECUTION_REVIEW else details["prompt"]
                intent = MessageIntent(details["generationThread"], prompt, purpose="discuss",
                                       address_agent_ids=(job["bot"],), idempotency_key=job["id"], automation_report=True)
                try:
                    ack = await CollaborationConductor(self.ctx).submit(
                        intent, {"userId": job["owner"], "isAdmin": False}, hydrate=False,
                    )
                except (CollaborationError, KeyError, ValueError):
                    await asyncio.to_thread(self.prepare, job, True)
                else:
                    await asyncio.to_thread(self.store.pending, job, ack["messageRunRequestId"])
                    return
            elif action == "stop":
                return
        for item in await asyncio.to_thread(self.store.ready, job):
            async with self.ctx.chat_store.provider_operation(item["integration"]):
                if prepared := await asyncio.to_thread(self.begin, job, item):
                    settings, target = prepared
                    state, message = await send(settings, target, job["body"], job["id"].replace("-", ""))
                    await asyncio.to_thread(self.store.finish, job, item, state, message)
        await asyncio.to_thread(self.store.settle, job)

    def prepare(self, job: dict[str, Any], fallback: bool = False) -> str:
        ctx = self.ctx
        if job["kind"] == EXECUTION_REVIEW:
            return prepare_review(ctx, job, fallback=fallback)
        with store_transaction(self.engine) as conn:
            if not locked(conn, job):
                return "stop"
            records = owned(ctx, job)
            if not records:
                skip(conn, job, "No longer active")
                return "stop"
            project, routine, task = records
            details = job["details"]
            live_review = details.get("taskUpdate") and "subscription" in details and job["kind"] in ("done", "review")
            result: dict[str, Any] = {}
            # Apply both the original and current preference. No generated
            # summary or supervision advice may add guidance to a plain notice.
            if details.get("noticeOnly") or (details.get("taskUpdate") and notice_only(project, job["kind"])):
                details.pop("advice", None)
            elif not details.get("recoverySequence") and (details.get("taskUpdate") or job["kind"] in ("done", "review")):
                relevant = job["kind"] == "done" and details["settings"].get("mode") == "relevant"
                if fallback:
                    result = dict(details.get("assessment") or {})
                    result.pop("summary", None)
                elif "request" in details:
                    output = generated(ctx, job)
                    if output is None and time.time() < details["deadline"]:
                        change(conn, job, due=time.time() + 5, lease=None)
                        return "stop"
                    result, details["usage"] = output or ({}, {})
                    if details.get("assessment"):
                        original = details["assessment"]
                        result = {**result, **original, "summary": result.get("summary") or ""}
                elif "prompt" not in details:
                    if details.get("taskUpdate"):
                        # Dependent Tasks can change while a summary is being generated.
                        # Add their current state only when rendering the final message.
                        if live_review:
                            details.pop("advice", None)
                        elif "subscription" in details and not details.get("advice"):
                            details["advice"] = review(ctx, task)
                        result, notes = {}, [details.get("advice", ""), (task.get("milestone") or {}).get("summary", ""),
                                             task.get("blockerReason") or task.get("waitingReason") or "",
                                             (task.get("lastRoundResult") or {}).get("note") or ""]
                    else:
                        result, notes = evidence(ctx, task)
                    details["assessment"] = result
                    if relevant and (incident(conn, job, result, preview=True) or
                                     (result.get("notify") is False and not result.get("incidentKey"))):
                        skip(conn, job, "No relevant findings")
                        return "stop"
                    if self.supported(project):
                        previous = [] if details.get("taskUpdate") else preceding(conn, job)
                        recent = [] if details.get("taskUpdate") else project_task_page(ctx, project, recent=True, limit=6)["tasks"]
                        details["prompt"] = prompt(project, routine, details["settings"], result, notes, previous, recent,
                                                   task_kind=job["kind"] if details.get("taskUpdate") else None)
                        details["generationThread"] = create_manager_conversation(ctx, project["id"])["threadId"]
                        change(conn, job, details=details)
                    else:
                        result.pop("summary", None)
                if "prompt" in details and not fallback:
                    return "generate"
                details.pop("prompt", None)
                if relevant and (incident(conn, job, result) or (
                    result.get("notify") is False and not result.get("incidentKey")
                )):
                    skip(conn, job, "No new findings")
                    return "stop"
            if live_review:
                details["language"] = ctx.auth_store.language_for_user(job["owner"])
                details["advice"] = review(ctx, task, language=details["language"])
            job["body"] = render(job, project, routine, result)
            thread = discussion(conn, job)
            if thread:
                try:
                    if not active_conversation(ctx.session_store.get_session_header(thread), project):
                        thread = None
                except KeyError:
                    thread = None
            if not thread:
                thread = create_manager_conversation(ctx, project["id"])["threadId"]
            publish(ctx, job, thread, job["body"])
            change(conn, job, body=job["body"], thread=thread, details=details, state="delivering")
            return "deliver"

    def supported(self, project: dict[str, Any]) -> bool:
        return project["botAgent"].get("executorKind") in ("codex", "claude", "pi") and any(
            computer_id(node) == project["computerId"] and node.get("online")
            and "automation-report" in (node.get("capabilities") or []) for node in self.ctx.registry.monitor_nodes()
        )

    def begin(self, job: dict[str, Any], item: dict[str, Any]) -> tuple[dict[str, Any], dict[str, str]] | None:
        ctx = self.ctx
        with store_transaction(self.engine) as conn:
            if not locked(conn, job):
                return None
            target = item["destination"]["target"]
            records = owned(ctx, job)
            provider = item["provider"]
            try:
                if records and (
                    job["kind"] == "test" or (records[1].get("routineReporting") or {}).get("notifyChannels")
                ):
                    project = records[0]
                    if not ctx.settings.channels_enabled:
                        logger.warning("Channel delivery disabled on Automation report worker for {}", provider)
                        mark(conn, item, state="failed", due=None)
                        return None
                    try:
                        settings = ctx.chat_store.connection_settings(item["integration"])
                    except ValueError:
                        logger.warning("Cannot read Channel credentials on Automation report worker for {}", provider)
                        mark(conn, item, state="failed", due=None)
                        return None
                    if (project.get(provider + "BindingRevision") == item["destination"]["binding"]
                            and target == ctx.chat_store.report_destination(item["integration"], job["owner"])
                            and authorized(ctx, settings, target, job["owner"], project)):
                        thread = conversation(ctx, project, conversation_key(target, job["bot"]))
                        if thread != item["thread"]:
                            publish(ctx, job, thread, job["body"])
                        mark(conn, item, thread=thread, state="sending", attempt=item["attempt"] + 1)
                        return settings, target
            except (KeyError, ValueError):
                pass
            mark(conn, item, state="skipped", due=None)
            return None
