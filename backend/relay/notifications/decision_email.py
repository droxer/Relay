"""Email still-open decisions through the configured transactional mailer."""

from __future__ import annotations

import asyncio
from typing import Any
from urllib.parse import quote, urlencode

from loguru import logger

from ..core.permission_requests import open_permission_request
from ..persistence.notification.store import DatabaseNotificationStore
from ..persistence.protocols import AuthStore
from ..persistence.session.protocol import SessionStore
from ..persistence.task.protocol import TaskStore
from ..security.user_handles import user_record
from .mailer import Mailer
from .rules import PERMISSION_REQUESTED, TASK_COMPLETED, workflow_decision_rows
from .templates import decision_email


class DecisionEmailWorker:
    interval_seconds = 15

    def __init__(self, store: DatabaseNotificationStore, auth: AuthStore, sessions: SessionStore,
                 tasks: TaskStore, mailer: Mailer, origin: str):
        self.store, self.auth, self.sessions, self.tasks = store, auth, sessions, tasks
        self.mailer, self.origin = mailer, origin
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def _target(self, notice: dict[str, Any]) -> str | None:
        data, user, kind = notice["data"], notice["user_id"], notice["kind"]
        if task_id := data.get("taskId"):
            task = self.tasks.get_task_record(task_id)
            if task.get("deletedAt") or task.get("ownerUserId") != user:
                return None
            if kind == TASK_COMPLETED:
                if task.get("status") != "review":
                    return None
                if project_id := task.get("projectId"):
                    routine = task.get("sourceRoutineId")
                    query = {"tab": "automations", "automation": routine, "run": task_id} if routine else {"tab": "tasks", "task": task_id}
                    return f"/projects/{quote(project_id, safe='')}?{urlencode(query)}"
                if routine := task.get("sourceRoutineId"):
                    return f"/automations/{quote(routine, safe='')}/runs/{quote(task_id, safe='')}"
                return f"/tasks/{quote(task_id, safe='')}"
            if (task.get("status") != "waiting_for_human" or task.get("waitingSessionId") != data.get("sessionId")
                    or (task.get("waitingRequest") or {}).get("questionId") != data.get("questionId")):
                return None
        session = self.sessions.get_session_header(data["sessionId"])
        if session.get("archived") or session.get("deletionRequestedAt"):
            return None
        if not data.get("taskId") and session.get("ownerUserId") != user:
            return None
        if kind == PERMISSION_REQUESTED and not open_permission_request(session, data["requestId"]):
            return None
        if data.get("workflowRunId") and not any(
            all(row["data"][key] == data[key] for key in ("workflowRunId", "assignmentId", "workflowState"))
            for row in workflow_decision_rows(session)
        ):
            return None
        prefix = f"/projects/{quote(session['projectId'], safe='')}" if session.get("projectId") else ""
        return f"{prefix}/threads/{quote(session['id'], safe='')}"

    def tick(self) -> None:
        for _ in range(8):
            if self._stop.is_set() or not (notice := self.store.claim_decision_email()):
                return
            user = notice["user_id"]
            if notice["kind"] in (notice["muted_kinds"] or []) or not self.store.decision_email_enabled(user):
                continue
            try:
                target = self._target(notice)
            except (KeyError, FileNotFoundError):
                continue
            recipient = user_record(self.auth, user) if target else None
            if target and recipient and (email := recipient.get("email")):
                result = self.mailer.send(decision_email(to=email, url=self.origin + target))
                if result.status != "sent":
                    logger.warning("Decision email was not delivered", notice_id=notice["id"], status=result.status)

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="relay-decision-email")

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(self.tick)
            except Exception:  # noqa: BLE001 - preserve the inbox and retry the worker after a storage outage
                logger.exception("Decision email worker failed")
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            await self._task
            self._task = None
