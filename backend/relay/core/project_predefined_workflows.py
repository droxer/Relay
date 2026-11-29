"""Per-Project participant selection for Predefined Workflows (pure rules)."""

from __future__ import annotations

from typing import Any, Literal, NotRequired, TypedDict

from .workflow_selection import PREDEFINED_WORKFLOWS

_PRESET_TEMPLATES = frozenset(item["template"] for item in PREDEFINED_WORKFLOWS)
_SAVED_PRESET_TEMPLATES = _PRESET_TEMPLATES | {"pipeline"}


class ProjectWorkflowSelection(TypedDict):
    agentIds: list[str] | None
    requireIndependentReview: NotRequired[Literal[True]]


def _valid_agent_ids(value: Any) -> bool:
    return (
        isinstance(value, list)
        and bool(value)
        and all(isinstance(item, str) and item for item in value)
        and len(set(value)) == len(value)
    )


def valid_predefined_workflows(value: Any) -> bool:
    return isinstance(value, dict) and all(
        template in _SAVED_PRESET_TEMPLATES
        and isinstance(selection, dict)
        and (
            set(selection) == {"agentIds"} and _valid_agent_ids(selection["agentIds"])
            or template == "build_review"
            and set(selection) == {"agentIds", "requireIndependentReview"}
            and selection["requireIndependentReview"] is True
            and (selection["agentIds"] is None or _valid_agent_ids(selection["agentIds"]))
        )
        for template, selection in value.items()
    )


def prune_removed_members(
    selections: dict[str, Any] | None, members: list[dict[str, Any]]
) -> dict[str, ProjectWorkflowSelection]:
    """Drop Agents the roster no longer lists; a disabled member stays selected."""
    listed = {member["agentId"] for member in members}
    pruned: dict[str, ProjectWorkflowSelection] = {}
    for template, value in (selections or {}).items():
        kept = [agent_id for agent_id in value["agentIds"] or [] if agent_id in listed]
        if kept or value.get("requireIndependentReview"):
            pruned[template] = {**value, "agentIds": kept or None}
    return pruned


def selected_agent_ids(project: dict[str, Any], style: str) -> list[str] | None:
    """The owner's selection for a template, or None when every Agent takes part."""
    selection = (project.get("predefinedWorkflows") or {}).get(style)
    return selection["agentIds"] if selection is not None else None
