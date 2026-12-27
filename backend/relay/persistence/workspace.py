"""SQL scopes shared by Workspace previews and their totals."""

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from sqlalchemy import bindparam, or_, select, true

from .sql import jsonb_fields
from .tables.projects import projects
from .tables.sessions import agent_runs, sessions
from .tables.tasks import task_sessions, tasks

THREAD_GOAL_PREVIEW_LENGTH = 512
ThreadSummaryPosition = tuple[datetime, str] | tuple[datetime, str, bool]

_THREAD_SNAPSHOT = sessions.c.snapshot
_WORKSPACE_KEYS = ("workspaceLayout", "workspaceSubpath", "deletionRequestedAt")
_THREAD_WORKSPACE = select(
    sessions.c.id,
    *(_THREAD_SNAPSHOT[key].label(key) for key in _WORKSPACE_KEYS),
).where(sessions.c.id == bindparam("thread_id"))
_POSTGRES_WORKSPACE_FIELDS = jsonb_fields(_THREAD_SNAPSHOT, *_WORKSPACE_KEYS)
_POSTGRES_THREAD_WORKSPACE = select(
    sessions.c.id, *_POSTGRES_WORKSPACE_FIELDS.c,
).select_from(sessions.join(_POSTGRES_WORKSPACE_FIELDS, true())).where(sessions.c.id == bindparam("thread_id"))


def thread_workspace_statement(dialect: str) -> Any:
    return _POSTGRES_THREAD_WORKSPACE if dialect == "postgresql" else _THREAD_WORKSPACE


@dataclass(frozen=True)
class ThreadListFilter:
    query: str
    kind: Literal["all", "chats", "tasks"]
    preview: bool = False
    ids: tuple[str, ...] | None = None


def workspace_thread_scope(
    sessions: Any, owner: str, *, project_id: str | None = None,
    team_id: str | None = None, agent_id: str | None = None,
    thread_filter: ThreadListFilter | None = None,
) -> list[Any]:
    filters = [sessions.c.owner_user_id == owner]
    if project_id is not None:
        filters.append(sessions.c.project_id == project_id)
    else:
        filters.append(sessions.c.snapshot["privateBotDiscussion"].as_boolean().is_not(True))
    if team_id is not None:
        filters.append(sessions.c.snapshot["teamId"].as_string() == team_id)
    if agent_id is not None:
        joined = select(agent_runs.c.session_id).where(agent_runs.c.logical_agent_id == agent_id)
        filters.append(or_(sessions.c.snapshot["ownerAgentId"].as_string() == agent_id, sessions.c.id.in_(joined)))
    if thread_filter is not None and thread_filter.ids is not None:
        filters.append(sessions.c.id.in_(thread_filter.ids))
    if thread_filter is not None and thread_filter.query:
        filters.append(or_(
            sessions.c.title.icontains(thread_filter.query, autoescape=True),
            sessions.c.task_goal.icontains(thread_filter.query, autoescape=True),
        ))
    if thread_filter is not None and thread_filter.kind != "all":
        linked = select(task_sessions.c.session_id).join(tasks, task_sessions.c.task_id == tasks.c.id).where(
            task_sessions.c.session_id == sessions.c.id, *workspace_task_scope(tasks, owner, include_deleted=True),
        ).exists()
        filters.append(linked if thread_filter.kind == "tasks" else ~linked)
    return filters


def workspace_task_scope(
    tasks: Any, owner: str, *, project_id: str | None = None,
    team_id: str | None = None, agent_id: str | None = None,
    include_deleted: bool = False,
) -> list[Any]:
    filters = [
        tasks.c.owner_user_id == owner,
        or_(tasks.c.project_id.is_(None), select(projects.c.id).where(projects.c.id == tasks.c.project_id).exists()),
    ]
    if not include_deleted:
        filters.append(tasks.c.deleted_at.is_(None))
    if project_id is not None:
        filters.append(tasks.c.project_id == project_id)
    if team_id is not None:
        filters.append(tasks.c.assigned_team_id == team_id)
    if agent_id is not None:
        filters.append(tasks.c.assigned_agent_id == agent_id)
    return filters
