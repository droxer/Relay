"""Lease-fenced report preparation, incident state and per-provider receipts."""
import time
from typing import Any

from sqlalchemy import delete, func, insert, select, update

from ..engine import store_transaction
from ..tables.reports import deliveries, incidents, reports
from .outbox import claim

RETRY = (60, 300, 1800)


def incident(conn: Any, job: dict[str, Any], result: dict[str, Any], *, preview: bool = False) -> bool:
    """Serialize incident changes per automation. True suppresses an unchanged alert."""
    key = result.get("incidentKey")
    if not key:
        return False
    where = (incidents.c.routine == job["routine"]) & (incidents.c.key == key)
    row = conn.execute(select(incidents).where(where).with_for_update()).mappings().first()
    if result.get("incidentState") == "recovered":
        if not preview:
            conn.execute(delete(incidents).where(where))
        return False
    severity = result.get("severity", "info")
    if row and row["severity"] == severity and job["created"] - row["notified"] < 86400:
        return True
    if preview:
        return False
    if row:
        conn.execute(update(incidents).where(where).values(severity=severity, notified=job["created"]))
    else:
        conn.execute(insert(incidents).values(routine=job["routine"], key=key, severity=severity, notified=job["created"]))
    return False


def matches(job: dict[str, Any]) -> Any:
    return (reports.c.id == job["id"]) & (reports.c.lease == job["lease"])


def receipt(item: dict[str, Any]) -> Any:
    return (deliveries.c.report == item["report"]) & (deliveries.c.provider == item["provider"])


def skip(conn: Any, job: dict[str, Any], reason: str) -> None:
    conn.execute(update(reports).where(matches(job)).values(
        state="skipped", due=None, lease=None, details={**job["details"], "reason": reason},
    ))
    conn.execute(update(deliveries).where(deliveries.c.report == job["id"], deliveries.c.due.is_not(None))
                 .values(state="skipped", due=None))


def locked(conn: Any, job: dict[str, Any]) -> bool:
    # The lease can outlive recovery and private publication. A second copy
    # of the same claim must not repeat either completed phase.
    query = select(reports.c.id).where(matches(job))
    if not job.get("body"):
        query = query.where(reports.c.body.is_(None))
    details = job["details"]
    if details.get("recovery") and not details.get("recoverySequence"):
        query = query.where(reports.c.details["recoverySequence"].as_integer().is_(None))
    return bool(conn.scalar(query.with_for_update()))


def preceding(conn: Any, job: dict[str, Any]) -> list[str]:
    return list(conn.scalars(select(reports.c.body).where(
        reports.c.routine == job["routine"], reports.c.body.is_not(None),
    ).order_by(reports.c.created.desc()).limit(3)))


def discussion(conn: Any, job: dict[str, Any]) -> str | None:
    return conn.scalar(select(reports.c.thread).where(
        reports.c.bot == job["bot"], reports.c.project == job["project"], reports.c.thread.is_not(None),
    ).order_by(reports.c.created.desc()).limit(1))


def change(conn: Any, job: dict[str, Any], **fields: Any) -> None:
    conn.execute(update(reports).where(matches(job)).values(**fields))


def mark(conn: Any, item: dict[str, Any], **fields: Any) -> None:
    conn.execute(update(deliveries).where(receipt(item)).values(**fields))


class ReportStore:
    def __init__(self, engine: Any):
        self.engine = engine

    def take(self) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            return claim(conn, time.time())

    def failed(self, job: dict[str, Any]) -> None:
        with store_transaction(self.engine) as conn:
            details = job["details"]
            count = details.get("errors", 0) + 1
            conn.execute(update(reports).where(matches(job)).values(
                details={**details, "errors": count}, lease=None, state="failed" if count > 3 else "retrying",
                due=None if count > 3 else time.time() + RETRY[count - 1],
            ))

    def pending(self, job: dict[str, Any], request: str) -> None:
        with store_transaction(self.engine) as conn:
            details = {**job["details"], "request": request, "deadline": time.time() + 300}
            details.pop("prompt", None)
            conn.execute(update(reports).where(matches(job)).values(
                details=details, state="generating", due=time.time() + 5, lease=None,
            ))

    def ready(self, job: dict[str, Any]) -> list[dict[str, Any]]:
        with store_transaction(self.engine) as conn:
            return [dict(row) for row in conn.execute(select(deliveries).where(
                deliveries.c.report == job["id"], deliveries.c.due <= time.time(),
            )).mappings()]

    def finish(self, job: dict[str, Any], item: dict[str, Any], state: str, message: str | None) -> None:
        due = None
        if state == "retrying":
            if item["attempt"] >= len(RETRY):
                state = "failed"
            else:
                due = time.time() + RETRY[item["attempt"]]
        with store_transaction(self.engine) as conn:
            if conn.scalar(select(reports.c.id).where(matches(job)).with_for_update()):
                conn.execute(update(deliveries).where(receipt(item)).values(state=state, message=message, due=due))

    def settle(self, job: dict[str, Any]) -> None:
        with store_transaction(self.engine) as conn:
            where = deliveries.c.report == job["id"]
            due = conn.scalar(select(func.min(deliveries.c.due)).where(where))
            states = set(conn.scalars(select(deliveries.c.state).where(where)))
            state = "retrying" if due else "partial" if states - {"delivered"} else "delivered"
            conn.execute(update(reports).where(matches(job)).values(state=state, due=due, lease=None))
