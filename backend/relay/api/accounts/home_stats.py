"""Personal activity summary for the signed-in user's Home page."""

from __future__ import annotations

from datetime import date, datetime, timedelta, tzinfo
from typing import Any

from fastapi import APIRouter, HTTPException, Request

from ...security.request_auth import require_user_session
from ..dashboard_range import resolve_dashboard_period, resolve_dashboard_zone
from ..deps import AppContextDep

router = APIRouter()

HOME_STATS_PERIODS = frozenset({"today", "week", "30d", "all"})


@router.get("/home/stats")
def home_stats(
    request: Request,
    ctx: AppContextDep,
    period: str | None = None,
    start: date | None = None,
    end: date | None = None,
    all_time: bool = False,
    tz: str | None = None,
    runtime: str | None = None,
) -> dict[str, Any]:
    """Return the signed-in user's tasks, conversations, runs, and token usage."""
    account = require_user_session(request, ctx.auth_store)
    user_id = account.get("userId")
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(409, "This account has no linked user.")
    if runtime is not None and (not runtime.strip() or len(runtime) > 128):
        raise HTTPException(422, "Invalid runtime.")
    zone = resolve_dashboard_zone(tz)
    if all_time:
        if period is not None and period != "all":
            raise HTTPException(422, "All time cannot be combined with period.")
        date_range = resolve_dashboard_period(start, end, zone, all_time=True)
        effective_period = "all"
    elif start is not None or end is not None:
        if period is not None:
            raise HTTPException(422, "Explicit dates cannot be combined with period.")
        date_range = resolve_dashboard_period(start, end, zone, all_time=False)
        effective_period = "custom"
    else:
        effective_period = "week" if period is None else period
        if effective_period not in HOME_STATS_PERIODS:
            raise HTTPException(422, "period must be one of: today, week, 30d, all.")
        all_time = effective_period == "all"
        date_range = None if all_time else _period_range(effective_period, zone)

    tasks = ctx.task_store.user_home_task_stats(
        user_id, date_range=date_range, zone=zone, all_time=all_time,
    )
    conversations = ctx.session_store.dashboard_conversation_metrics(
        date_range=date_range, zone=zone, all_time=all_time, owner_user_id=user_id,
    )
    token_metrics = ctx.session_store.dashboard_token_metrics(
        zone=zone, date_range=date_range, all_time=all_time, owner_user_id=user_id, runtime_filter=runtime,
    )
    runtimes = token_metrics["runtimes"]
    selected = [row for row in runtimes if runtime is None or row["agent"] == runtime]
    total_runs = sum(int(row["runs"]) for row in selected)
    reported_runs = sum(int(row["reportedRuns"]) for row in selected)

    return {
        "period": effective_period,
        "runtime": runtime,
        "startDate": date_range[0].isoformat() if date_range else None,
        "endDate": date_range[1].isoformat() if date_range else None,
        "timeZone": str(zone),
        "tasks": tasks,
        "conversations": {
            "total": conversations["total"],
            "chats": conversations["chats"],
            "projectChats": conversations["projectChats"],
            "standaloneChats": conversations["standaloneChats"],
            "taskRuns": conversations["taskRuns"],
            "automationRuns": conversations["automationRuns"],
        },
        "runs": {
            "total": total_runs,
            "reported": reported_runs,
            "unreported": max(0, total_runs - reported_runs),
            "runtimes": runtimes,
        },
        "tokens": {
            "available": token_metrics["available"],
            "bucketSize": token_metrics["bucketSize"],
            "fresh": token_metrics["fresh"],
            "input": token_metrics["totalInput"],
            "output": token_metrics["totalOutput"],
            "cacheWrite": token_metrics["totalCacheWrite"],
            "cacheRead": token_metrics["totalCacheRead"],
            "cache": token_metrics["totalCache"],
            "total": token_metrics["total"],
            "daily": token_metrics["daily"],
            "unreportedRuns": token_metrics["unreportedRuns"],
        },
    }


def _period_range(period: str, zone: tzinfo, *, now: datetime | None = None) -> tuple[date, date]:
    today = (now or datetime.now(zone)).astimezone(zone).date()
    if period == "today":
        return today, today
    if period == "week":
        # ISO calendar week: Monday through today in the viewer's time zone.
        return today - timedelta(days=today.weekday()), today
    # 30d: 30 calendar days ending today.
    return today - timedelta(days=29), today
