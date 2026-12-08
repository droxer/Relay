"""Filter and page Automation definitions by schedule state."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from .task_listing import task_list_text_order

AUTOMATION_LIST_STATES = ("running", "due", "scheduled", "listening", "on_demand", "completed", "paused")
AUTOMATION_LIST_SORTS = ("title", "priority", "assignee", "nextRun")
LIVE_OCCURRENCE_STATUSES = ("assigned", "queued", "running", "review")
RUNNING_OCCURRENCE_STATUSES = ("running", "review")


@dataclass(frozen=True)
class AutomationListRequest:
    owner: str
    now: datetime
    project_id: str = ""
    computer_id: str = ""
    search: str = ""
    tag: str = ""
    agent: str = ""
    assignee: str = ""
    trigger: str = ""
    state: str = ""
    sort: str = ""
    page: int = 1
    unplaced_page: int = 1
    missing_agent: str = "Unavailable agent"
    missing_team: str = "Unavailable team"
    workflow: str = "Workflow"
    unassigned: str = "Unassigned"


def automation_listing_projection(
    task_id: str, title: str, description: str, number: int | None,
    tags: list[str], triggers: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Stable keys for database search, ordering, and schedule classification."""
    ref = f"AUTO-{number}" if number is not None else task_id
    return {
        "title": task_list_text_order(title),
        "search": f"{ref} {title} {description} {task_id} {' '.join(tags)}".lower(),
        "tags": [{"key": tag.lower(), "label": tag} for tag in tags],
        "kinds": list(dict.fromkeys(trigger["kind"] for trigger in triggers)),
        "hasTriggers": bool(triggers),
        "onlyOnce": all(trigger["kind"] == "schedule" and "once" in trigger.get("schedule", {}).get("repeat", {})
                        for trigger in triggers),
        "oneOff": is_one_off(triggers),
    }


def is_one_off(triggers: Sequence[Mapping[str, Any]]) -> bool:
    match triggers:
        case [{"kind": "schedule", "schedule": {"repeat": {"once": _}}}]:
            return True
    return False
