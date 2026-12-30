"""Capture destinations at the transition, never rediscover recipients on retry."""
import time
from typing import Any

from sqlalchemy import delete, insert, select, update

from ...core.project_roles import project_bot_id
from ...core.ids import new_database_id
from ..automation.store import occurrence_outcome
from ..tables.chat import integrations
from ..tables.projects import projects
from ..tables.reports import deliveries, incidents, reports
from ..tables.tasks import tasks
from .supervision import current

SWITCH = {"started": "notifyOnStart", "failed": "notifyOnFailure", "attention": "notifyOnAttention",
          "review": "notifyOnAttention", "paused": "notifyOnAutoPause"}


def transition(before: dict[str, Any], task: dict[str, Any]) -> str | None:
    if task.get("isRoutine"):
        if task.get("routineState") == "paused_by_relay" and before.get("routineState") != "paused_by_relay":
            return "paused"
        return None
    if not task.get("sourceRoutineId"):
        return None
    outcome = occurrence_outcome(before, task)
    if outcome:
        return None if outcome == "done" and before.get("status") == "review" else outcome
    status = task.get("status")
    if status == "waiting_for_human" and (
        before.get("status") != status or before.get("waitingRequest") != task.get("waitingRequest")
    ):
        return "attention"
    if status != before.get("status"):
        return {"running": "started", "review": "review"}.get(str(status))
    return None


def task_bot_active(project: dict[str, Any], task: dict[str, Any]) -> bool:
    return bool(project.get("botAgent") and project_bot_id(project)
                and project.get("enabled", True) and not project.get("archivedAt")
                and project["ownerUserId"] == task.get("ownerUserId") and project["id"] == task.get("projectId")
                and not task.get("deletedAt") and not task.get("isRoutine") and not task.get("sourceRoutineId"))


def task_update_enabled(project: dict[str, Any], task: dict[str, Any]) -> bool:
    return bool(project.get("taskUpdatesEnabled") and task_bot_active(project, task))


def notice_only(project: dict[str, Any], kind: str) -> bool:
    return project.get("taskRecoveryMode") == "notify" and kind in ("failed", "blocked", "attention", "delayed")


def recovery_trigger(task: dict[str, Any]) -> bool:
    if task.get("status") == "waiting_for_human":
        return bool(task.get("waitingRequest"))
    return task.get("status") == "failed" or (
        task.get("status") == "blocked" and (task.get("attention") or {}).get("source") in ("dispatch", "execution")
    )


def task_update_kind(task: dict[str, Any]) -> str | None:
    if task.get("status") == "blocked":
        return "failed" if (task.get("attention") or {}).get("code") == "execution_failed" else "blocked"
    return {"done": "done", "waiting_for_human": "attention", "failed": "failed"}.get(task.get("status", ""))


def record_transition(conn: Any, before: dict[str, Any], task: dict[str, Any]) -> None:
    if not task.get("projectId"):
        return
    if task.get("deletedAt"):
        if task.get("id"):
            target = reports.c.routine if task.get("isRoutine") else reports.c.occurrence
            conn.execute(delete(deliveries).where(deliveries.c.report.in_(select(reports.c.id).where(target == task["id"]))))
            conn.execute(delete(reports).where(target == task["id"]))
            conn.execute(delete(incidents).where(incidents.c.routine == task["id"]))
        return
    if not task.get("isRoutine") and not task.get("sourceRoutineId"):
        kind = task_update_kind(task)
        review = task.get("supervision") and task.get("status") == "review" and before.get("status") != "review"
        attempt = (task.get("attention") or {}).get("workflowAssignmentId")
        new_failure = attempt and attempt != (before.get("attention") or {}).get("workflowAssignmentId")
        if review or (kind and (kind != task_update_kind(before) or new_failure or
                     (kind == "attention" and before.get("waitingRequest") != task.get("waitingRequest")))):
            project = conn.scalar(select(projects.c.snapshot).where(projects.c.id == task["projectId"]))
            if project and task_bot_active(project, task):
                watch = current(conn, task, project)
                mode = project.get("taskRecoveryMode", "assisted")
                # Notify only still checks unresolved decisions, independently of private updates.
                recover = recovery_trigger(task) and mode in ("notify", "assisted", "autonomous")
                if recover or (project.get("taskUpdatesEnabled") and (kind or watch)):
                    enqueue(conn, project, task, task, kind or "review", task_update=True, watch=watch,
                            recovery_mode=mode if recover else None)
        return
    kind = transition(before, task)
    if not kind:
        return
    routine = task if kind == "paused" else conn.scalar(select(tasks.c.snapshot).where(
        tasks.c.id == task["sourceRoutineId"], tasks.c.deleted_at.is_(None), tasks.c.is_routine.is_(True),
    ))
    if not routine or routine.get("projectId") != task["projectId"] or routine.get("ownerUserId") != task.get("ownerUserId"):
        return
    prefs = routine.get("routineReporting") or {}
    if not prefs.get("enabled") or (kind in SWITCH and not prefs.get(SWITCH[kind])):
        return
    project = conn.scalar(select(projects.c.snapshot).where(projects.c.id == task["projectId"]))
    if not project or not active(project, routine):
        return
    if kind == "started" and conn.scalar(select(reports.c.id).where(
        reports.c.occurrence == task["id"], reports.c.kind == kind,
    ).limit(1)):
        return
    enqueue(conn, project, routine, task, kind)


def active(project: dict[str, Any], routine: dict[str, Any]) -> bool:
    return bool(project.get("botAgent") and project.get("botAgentId") and project.get("automationReportsEnabled", True)
                and project.get("enabled", True) and not project.get("archivedAt")
                and project.get("ownerUserId") == routine.get("ownerUserId")
                and project["id"] == routine.get("projectId") and not routine.get("deletedAt"))


def enqueue(conn: Any, project: dict[str, Any], routine: dict[str, Any], task: dict[str, Any], kind: str, *,
            task_update: bool = False, watch: dict[str, Any] | None = None,
            recovery_mode: str | None = None) -> str:
    now = time.time()
    key = new_database_id()
    prefs = {} if task_update else routine.get("routineReporting") or {}
    fence = {"subscription": watch["subscription"], "sequence": watch["sequence"]} if watch else {}
    if watch and watch.get("advice"):
        fence.update(phase=watch["phase"], advice=watch["advice"])
    if task_update and notice_only(project, kind):
        fence["noticeOnly"] = True
    if recovery_mode:
        fence["recovery"] = {
            "mode": recovery_mode, "sequence": task["eventCount"], "projectVersion": project["version"],
            "notify": bool(project.get("taskUpdatesEnabled")),
            "session": (task.get("attention") or {}).get("sessionId") or task.get("waitingSessionId"),
        }
    skipped = kind == "done" and prefs.get("mode") == "exceptions"
    conn.execute(insert(reports).values(
        id=key, owner=project["ownerUserId"], project=project["id"], bot=project["botAgentId"],
        routine=routine["id"], occurrence=task["id"], kind=kind, created=now,
        state="skipped" if skipped else "pending", due=None if skipped else now,
        details={"settings": prefs, **fence, **({"taskUpdate": True} if task_update else {}), "question": (task.get("waitingRequest") or {}).get("questionId"),
                 **({"reason": "Exceptions only"} if skipped else {})},
    ))
    if skipped or (kind != "test" and not prefs.get("notifyChannels")):
        return key
    for provider in ("feishu", "telegram"):
        if not (integration := project.get(provider + "IntegrationId")):
            continue
        channel = conn.scalar(select(integrations.c.payload).where(integrations.c.integration_id == integration)) or {}
        target = dict(channel.get("reportDestination") or {})
        target.pop("appIdentity", None)
        valid = target and channel.get("status") == "active" and channel.get("ownerUserId") == project["ownerUserId"]
        conn.execute(insert(deliveries).values(
            report=key, provider=provider, integration=integration,
            destination={"binding": project.get(provider + "BindingRevision"), "target": target},
            state="pending" if valid else "relink", attempt=0, due=now if valid else None,
        ))
    return key


def relink_required(conn: Any, key: str) -> list[str]:
    return list(conn.scalars(select(deliveries.c.provider).where(
        deliveries.c.report == key, deliveries.c.state == "relink",
    )))


def claim(conn: Any, now: float) -> dict[str, Any] | None:
    row = conn.execute(select(reports).where(reports.c.due <= now)
                       .order_by(reports.c.due, reports.c.created).limit(1).with_for_update(skip_locked=True)).mappings().first()
    if row is None:
        return None
    lease = new_database_id()
    if not conn.execute(update(reports).where(reports.c.id == row["id"], reports.c.due <= now)
                        .values(lease=lease, due=now + 120)).rowcount:
        return None
    # A worker that vanished after starting a send may already have delivered it.
    conn.execute(update(deliveries).where(deliveries.c.report == row["id"], deliveries.c.state == "sending")
                 .values(state="uncertain", due=None))
    return {**row, "lease": lease}
