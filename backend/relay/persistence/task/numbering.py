"""Human-facing task numbers, counted per scope.

Each Project counts its tasks; each User counts standalone tasks and, separately,
automations (``AUTO-<n>``). ``task.created`` and ``task.project_set`` carry the
scope's next number, including when changing projects. ``task.numbered`` backfills
older tasks. Counters only climb: deleted or moved tasks leave spent numbers.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

NUMBERED_EVENT = "task.numbered"


def task_number_scope(task: dict[str, Any]) -> str:
    """The counter ``task`` draws from; accepts a task or a created payload."""
    owner = task.get("ownerUserId") or ""
    if task.get("isRoutine"):
        return f"automation:{owner}"
    if task.get("projectId"):
        return f"project:{task['projectId']}"
    return f"issue:{owner}"


def _scope_for_event(event: dict[str, Any]) -> str | None:
    if event.get("number") is not None:
        return None
    if event.get("type") == "task.created":
        return task_number_scope(event)
    if event.get("type") == "task.project_set":
        return f"project:{event['projectId']}"
    return None


def number_task_events(
    events: list[dict[str, Any]], next_number: Callable[[str], int]
) -> list[dict[str, Any]]:
    """Return ``events`` with a number on each event that fixes a scope."""
    numbered = []
    for event in events:
        scope = _scope_for_event(event)
        numbered.append(
            event
            if scope is None
            else {**event, "number": next_number(scope), "numberScope": scope}
        )
    return numbered


def apply_task_number(task: dict[str, Any], event: dict[str, Any]) -> None:
    """Fold an event's number into a materializing task, if it carries one."""
    if event.get("number") is not None:
        task["number"] = int(event["number"])
        task["numberScope"] = event["numberScope"]
