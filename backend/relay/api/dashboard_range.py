from __future__ import annotations

from datetime import UTC, date, datetime, timedelta, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException


def resolve_dashboard_zone(name: str | None) -> tzinfo:
    if not name or len(name) > 64:
        return UTC
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return UTC


def resolve_dashboard_period(
    start: date | None,
    end: date | None,
    zone: tzinfo,
    *,
    all_time: bool = False,
) -> tuple[date, date] | None:
    if all_time:
        if start is not None or end is not None:
            raise HTTPException(422, "All time cannot be combined with explicit dates.")
        return None
    if start is None and end is None:
        end = datetime.now(zone).date()
        return end - timedelta(days=6), end
    if (
        start is None
        or end is None
        or not date.min < start <= end < date.max
        or not 0 <= (end - start).days < 366
    ):
        raise HTTPException(422, "Choose both dates in order, covering at most 366 days.")
    return start, end
