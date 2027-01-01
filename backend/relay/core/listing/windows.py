"""Page already-filtered, ordered collections by list or Project."""

from collections import Counter
from collections.abc import Mapping
from typing import Any

FOLDER_SIZE = 10


def task_list_window[T](rows: list[T], requested_page: int, size: int) -> tuple[list[T], dict[str, int]]:
    page = min(requested_page, max(1, (len(rows) + size - 1) // size))
    start = (page - 1) * size
    return rows[start:start + size], {"page": page, "total": len(rows)}


def project_window[T: Mapping[str, Any]](rows: list[T], pages: Mapping[str, int]) -> tuple[list[T], dict[str, int]]:
    totals: Counter[str] = Counter()
    visible = []
    for row in rows:
        key = row["project_id"] or "none"
        totals[key] += 1
        if totals[key] <= pages.get(key, 1) * FOLDER_SIZE:
            visible.append(row)
    return visible, dict(totals)
