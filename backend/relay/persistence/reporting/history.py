"""Bounded report views and receipt actions."""
from typing import Any
import time

from sqlalchemy import select, update, func

from ..engine import store_transaction
from ..tables.reports import deliveries, reports
from ..tables.tasks import tasks


def history(engine: Any, owner: str, routine: str, runs: list[str] | None = None) -> list[dict[str, Any]]:
    query = select(reports).where(reports.c.owner == owner, reports.c.routine == routine)
    if runs is not None:
        query = query.where(reports.c.occurrence.in_(runs))
    with store_transaction(engine) as conn:
        rows = conn.execute(query.order_by(reports.c.created.desc()).limit(300)).mappings().all()
        result = {r["id"]: {
            "id": r["id"], "routineId": routine, "runId": r["occurrence"], "created": r["created"], "kind": r["kind"],
            "state": r["state"], "text": r["body"], "threadId": r["thread"],
            "reason": r["details"].get("reason"), "usage": r["details"].get("usage"), "channels": [],
        } for r in rows}
        if result:
            for item in conn.execute(select(deliveries).where(deliveries.c.report.in_(result.keys()))).mappings():
                result[item["report"]]["channels"].append({
                    "provider": item["provider"], "state": item["state"], "attempt": item["attempt"],
                })
        return list(result.values())


def retry(engine: Any, owner: str, routine: str, key: str, provider: str) -> bool:
    with store_transaction(engine) as conn:
        target = reports.c.id == key
        row = conn.execute(select(reports).where(
            target, reports.c.owner == owner, reports.c.routine == routine,
        ).with_for_update()).mappings().first()
        if not row or not row["body"] or row["lease"]:
            return False
        now = time.time()
        updated = conn.execute(update(deliveries).where(
            deliveries.c.report == key, deliveries.c.provider == provider,
            deliveries.c.state.in_(("failed", "uncertain")),
        ).values(state="pending", due=now, attempt=0))
        if updated.rowcount:
            conn.execute(update(reports).where(target).values(due=now, state="pending"))
            return True
        return False


def count_enabled(engine: Any, owner: str, project: str) -> int:
    with store_transaction(engine) as conn:
        return int(conn.scalar(select(func.count()).select_from(tasks).where(
            tasks.c.owner_user_id == owner, tasks.c.project_id == project, tasks.c.is_routine.is_(True),
            tasks.c.deleted_at.is_(None), tasks.c.snapshot["routineReporting"]["enabled"].as_boolean().is_(True),
            tasks.c.snapshot["routineReporting"]["notifyChannels"].as_boolean().is_(True),
        )) or 0)


def reply_context(ctx: Any, project: dict[str, Any], data: dict[str, str], thread: str) -> str | None:
    with store_transaction(ctx.task_store.engine) as conn:
        rows = conn.execute(select(reports.c.occurrence, reports.c.routine, deliveries.c.destination).join(
            deliveries, deliveries.c.report == reports.c.id,
        ).where(
            reports.c.owner == project["ownerUserId"], reports.c.project == project["id"],
            reports.c.bot == project["botAgentId"], deliveries.c.thread == thread,
            deliveries.c.integration == data["integrationId"], deliveries.c.provider == data["provider"],
            deliveries.c.message == data["replyTo"],
        ).limit(2)).mappings().all()
        if len(rows) != 1:
            return None
        row = rows[0]
        target = row["destination"]["target"]
        if any(target.get(field) != data.get(field) for field in ("tenantId", "conversationId", "externalUserId")):
            return None
        if ctx.chat_store.report_destination(data["integrationId"], project["ownerUserId"]) != target:
            return None
        return f"Automation {row['routine']}, run {row['occurrence']}"
