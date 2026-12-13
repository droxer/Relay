"""Create read-only GitHub Issue snapshots in a Project backlog."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ..core.task_tags import MAX_TAGS, normalize_tag
from ..security.actor import Actor
from .creation import TaskCreateRequest, create_task
from .github_issues import Repository
from .requests import TaskRequestReader

PROVIDER = "github"


def issue_ref(repo: Repository, number: int) -> str:
    """The stable key of one issue; GitHub names are case-insensitive."""
    identity = f"id:{repo.id}" if repo.id else repo.full_name.lower()
    return f"{PROVIDER}:{identity}#{number}"


@dataclass(frozen=True)
class ImportDestination:
    owner_user_id: str
    project: dict[str, Any] | None

    def holds(self, task: dict[str, Any]) -> bool:
        if self.project:
            return task.get("projectId") == self.project["id"]
        return not task.get("projectId") and task.get("ownerUserId") == self.owner_user_id


def imported_tasks(
    task_store: Any, repo: Repository, numbers: list[int], destination: ImportDestination
) -> dict[str, dict[str, Any]]:
    """The live task each ``ref`` already became in ``destination``."""
    # Legacy imports only have the path. Skip them when matching the same destination.
    legacy = Repository(repo.owner, repo.name)
    refs = list({issue_ref(identity, n) for identity in (repo, legacy) for n in numbers})
    return {
        issue_ref(repo, task["externalSource"]["number"]): task
        for task in task_store.find_tasks_by_external_refs(refs)
        if destination.holds(task)
    }


def task_fields(repo: Repository, issue: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """The create body and ``externalSource`` one issue becomes."""
    reference = f"{repo.full_name}#{issue['number']}"
    fields: dict[str, Any] = {
        "title": issue["title"] or reference,
        "description": issue["body"],
    }
    if tags := _label_tags(issue.get("labels") or []):
        fields["tags"] = tags
    source = {
        "provider": PROVIDER,
        "ref": issue_ref(repo, issue["number"]),
        "repository": repo.full_name,
        "number": issue["number"],
        "url": issue["url"],
    }
    return fields, source


def _label_tags(labels: list[str]) -> list[str]:
    """Labels that are valid tags, first spelling wins; the rest are dropped."""
    tags: list[str] = []
    seen: set[str] = set()
    for label in labels:
        try:
            tag = normalize_tag(label)
        except ValueError:
            continue
        if tag.casefold() not in seen:
            seen.add(tag.casefold())
            tags.append(tag)
    return tags[:MAX_TAGS]


@dataclass(frozen=True)
class ImportRequest:
    repo: Repository
    destination: ImportDestination
    reader: TaskRequestReader
    project_session_fields: Callable[[dict[str, Any]], dict[str, Any]]


def create_issue_task(ctx: Any, actor: Actor, request: ImportRequest, issue: dict[str, Any]) -> dict[str, Any]:
    fields, source = task_fields(request.repo, issue)
    source.update(synced=True, labels=issue["labels"], author=issue["author"], createdAt=issue["createdAt"])
    destination = request.destination
    return create_task(
        ctx,
        actor,
        TaskCreateRequest(
            body={**fields, "status": "backlog"},
            reader=request.reader,
            title=fields["title"],
            owner=destination.owner_user_id,
            assignee=destination.owner_user_id,
            project=destination.project,
            project_session_fields=request.project_session_fields,
            external_source=source,
        ),
    )
