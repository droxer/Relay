"""Reading tasks: one task, lists, per-thread lists, and summaries.

A mixin of ``DatabaseTaskStore``; it shares the store's engine and tables
(declared on ``TaskStoreState``) and is not used on its own.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime
from typing import Any

from sqlalchemy import (
    ARRAY,
    Text,
    and_,
    cast,
    func,
    or_,
    select,
    true,
    tuple_,
)
from sqlalchemy.dialects.postgresql import JSONB

from ...core.permission_requests import DEFAULT_TASK_PERMISSION_MODE
from ..engine import store_transaction
from ..sql import jsonb_fields, names_no_uuid_row
from ..tables.sessions import sessions
from ..workspace import workspace_task_scope
from .flow import user_wip_limit, wip_count_query
from .reducer import materialize_task_events
from .rows import (
    compact_task_snapshot,
    compact_task_summary,
    task_snapshot_without_occurrences,
)
from .state import TaskStoreState
from .visibility import live_owned_tasks, live_tasks

_ACTIVITY_EVENT_TYPES = (
    "task.created", "task.assigned", "task.unassigned", "task.project_set", "task.status",
    "task.session_linked", "task.session_unlinked", "task.occurrence_created", "task.dispatch_outcome", "task.activity",
)
_LIFECYCLE_EVENT_TYPES = ("task.status", "task.execution.claimed", "task.session_linked")


def _snapshot_activity_page(
    history: list[dict[str, Any]], *, limit: int, before: int | None,
) -> dict[str, Any]:
    activity = [
        (sequence, event) for sequence, event in enumerate(history) if event.get("type") in _ACTIVITY_EVENT_TYPES
    ]
    end = len(activity)
    if before is not None:
        anchor = next((index for index, (sequence, _) in enumerate(activity) if sequence == before), None)
        if anchor is None:
            raise ValueError("Invalid Task Activity cursor.")
        end = anchor
    start = max(0, end - limit)
    previous = next((
        event.get("status") for _, event in reversed(activity[:start]) if event.get("type") == "task.status"
    ), None)
    return {
        "events": [event for _, event in activity[start:end]],
        "nextBefore": activity[start][0] if start else None,
        "previousStatus": previous or "backlog",
    }


class TaskReadRows(TaskStoreState):
    def work_page(
        self, owner: str, *, project_id: str | None, automation: bool,
        limit: int = 50, cursor: str = "", status: str = "", query: str = "",
        computer_id: str | None = None,
    ) -> dict[str, Any]:
        """Bounded, owner-scoped Task/Automation snapshots without event hydration."""
        filters = [self.tasks.c.owner_user_id == owner, self.tasks.c.deleted_at.is_(None),
                   self.tasks.c.is_routine.is_(automation), self.tasks.c.project_id == project_id]
        if computer_id is not None:
            filters.append(func.coalesce(
                self.tasks.c.snapshot["computerId"].as_string(),
                self.tasks.c.snapshot["workspaceBinding"]["computerId"].as_string(),
            ) == computer_id)
        if status:
            filters.append(self.tasks.c.routine_state == status if automation else self.tasks.c.status == status)
        if query:
            filters.append(self.tasks.c.title_casefold.contains(query.casefold(), autoescape=True))
        statement = select(self.tasks.c.snapshot, self.tasks.c.version).where(*filters)
        if cursor:
            column = cast(self.tasks.c.id, Text) if names_no_uuid_row(self.engine, cursor) else self.tasks.c.id
            statement = statement.where(column > cursor)
        with store_transaction(self.engine) as conn:
            total = int(conn.scalar(select(func.count()).select_from(self.tasks).where(*filters)) or 0)
            rows = conn.execute(statement.order_by(self.tasks.c.id).limit(limit + 1)).mappings().all()
        page = [compact_task_summary(row["snapshot"], event_count=int(row["version"])) for row in rows[:limit]]
        return {"tasks": page, "total": total, "nextCursor": page[-1]["id"] if len(rows) > limit else None}

    def wip_limit_for_user(self, scope: str) -> int:
        with store_transaction(self.engine) as conn:
            return user_wip_limit(conn, scope)

    def count_wip(self, scope: str) -> int:
        with store_transaction(self.engine) as conn:
            return int(conn.scalar(wip_count_query(scope)) or 0)

    def get_task(self, task_id: str) -> dict[str, Any]:
        return self._read_task(task_id, include_history=True)

    def get_task_record(self, task_id: str, *, for_update: bool = False) -> dict[str, Any]:
        return self._read_task(task_id, include_history=False, for_update=for_update)

    def get_task_header(self, task_id: str) -> dict[str, Any]:
        """Read the Task identity and access fields without loading any events."""
        if names_no_uuid_row(self.engine, task_id):
            raise KeyError(task_id)
        tasks = self.tasks
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(
                tasks.c.id, tasks.c.owner_user_id.label("ownerUserId"), tasks.c.deleted_at.label("deletedAt"),
                tasks.c.project_id.label("projectId"), tasks.c.is_routine.label("isRoutine"),
            ).where(tasks.c.id == task_id)).mappings().first()
        if row is None:
            raise KeyError(task_id)
        return dict(row)

    def task_lifecycle_events(self, task_id: str) -> list[dict[str, Any]]:
        events = self.events
        with store_transaction(self.engine) as conn:
            selected = list(conn.scalars(select(events.c.payload).where(
                events.c.task_id == task_id, events.c.type.in_(_LIFECYCLE_EVENT_TYPES),
            ).order_by(events.c.sequence)))
            if selected:
                return selected
            history = self._snapshot_task_events(conn, task_id)
        return [event for event in history if event.get("type") in _LIFECYCLE_EVENT_TYPES]

    def task_activity_page(self, task_id: str, *, limit: int, before: int | None) -> dict[str, Any]:
        events = self.events
        owned = events.c.task_id == task_id
        sequence = events.c.sequence
        newest = sequence.desc()
        # The reducer applies transitions in sequence order. Wall clocks can
        # differ across writers or move backwards between two appends.
        page = select(events.c.payload, sequence).where(
            owned, events.c.type.in_(_ACTIVITY_EVENT_TYPES),
        ).order_by(newest).limit(limit + 1)
        with store_transaction(self.engine) as conn:
            if before is not None:
                anchor = conn.scalar(select(sequence).where(owned, sequence == before))
                if anchor is None:
                    return self._legacy_task_activity(conn, task_id, limit=limit, before=before)
                page = page.where(sequence < anchor)
            rows = conn.execute(page).mappings().all()
            window = rows[:limit]
            if not window:
                if before is None:
                    return self._legacy_task_activity(conn, task_id, limit=limit, before=None)
                return {"events": [], "nextBefore": None, "previousStatus": "backlog"}
            oldest = window[-1]
            previous = conn.scalar(select(events.c.payload["status"].as_string()).where(
                owned, events.c.type == "task.status", sequence < oldest["sequence"],
            ).order_by(newest).limit(1))
        return {
            "events": [row["payload"] for row in reversed(window)],
            "nextBefore": oldest["sequence"] if len(rows) > limit else None,
            "previousStatus": previous or "backlog",
        }

    def _legacy_task_activity(self, conn: Any, task_id: str, *, limit: int, before: int | None) -> dict[str, Any]:
        return _snapshot_activity_page(self._snapshot_task_events(conn, task_id), limit=limit, before=before)

    def _snapshot_task_events(self, conn: Any, task_id: str) -> list[dict[str, Any]]:
        # Treat the snapshot as the log only when no durable event rows exist.
        events = self.events
        has_events = conn.scalar(select(select(events.c.sequence).where(events.c.task_id == task_id).exists()))
        if has_events:
            return []
        return conn.scalar(select(self.tasks.c.snapshot["events"]).where(self.tasks.c.id == task_id)) or []

    def _read_task(self, task_id: str, *, include_history: bool, for_update: bool = False) -> dict[str, Any]:
        if names_no_uuid_row(self.engine, task_id):
            raise KeyError(task_id)
        with store_transaction(self.engine) as conn:
            snapshot_column = self.tasks.c.snapshot
            if not include_history:
                snapshot_column = task_snapshot_without_occurrences(snapshot_column, conn.dialect.name).label("snapshot")
            statement = select(self.tasks.c.id, snapshot_column, self.tasks.c.version).where(self.tasks.c.id == task_id)
            row = conn.execute(statement.with_for_update() if for_update else statement).mappings().first()
            if not row:
                raise KeyError(task_id)
            snapshot = row["snapshot"] or {}
            version = int(row["version"] or 0)
            if not include_history and snapshot.get("eventCount") == version:
                return compact_task_snapshot(snapshot, event_count=version)
            events = self._events_for_task(conn, row["id"])
            if not events:
                events = list(snapshot.get("events", []))
            record = materialize_task_events(events) if events else snapshot
            return record if include_history else compact_task_snapshot(record, event_count=version)

    def legacy_standalone_team_task_assignments(self) -> list[dict[str, Any]]:
        tasks = self.tasks
        snapshot = tasks.c.snapshot
        with store_transaction(self.engine) as conn:
            rows = conn.execute(select(
                tasks.c.id, tasks.c.assigned_team_id.label('assignedTeamId'),
                tasks.c.owner_user_id.label('ownerUserId'), tasks.c.assignee_user_id.label('assigneeUserId'),
                snapshot['assignedWorkflowId'].as_string().label('assignedWorkflowId'),
                snapshot['collaborationStyle'].as_string().label('collaborationStyle'),
            ).where(
                tasks.c.project_id.is_(None), tasks.c.deleted_at.is_(None),
                tasks.c.assigned_team_id.is_not(None),
            ).order_by(tasks.c.id)).mappings().all()
        return [{**row, 'id': str(row['id']), 'assignedTeamId': str(row['assignedTeamId'])} for row in rows]

    def list_tasks(
        self, *, user_id: str | None = None, limit: int | None = None
    ) -> list[dict[str, Any]]:
        statement = (
            select(self.tasks.c.id, self.tasks.c.snapshot)
            .where(*live_tasks(self.tasks))
            .order_by(self.tasks.c.updated_at.desc(), self.tasks.c.id.desc())
        )
        if user_id is not None:
            statement = statement.where(self.tasks.c.owner_user_id == user_id)
        if limit is not None:
            statement = statement.limit(max(1, limit))
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).mappings().all()
            histories = defaultdict(list)
            # Use the IDs actually selected above, so concurrent ordering
            # changes cannot substitute a different page between queries.
            ids = [row["id"] for row in rows]
            for offset in range(0, len(ids), 500):
                for row in conn.execute(
                    select(self.events.c.task_id, self.events.c.payload)
                    .where(self.events.c.task_id.in_(ids[offset : offset + 500]))
                    .order_by(self.events.c.task_id, self.events.c.sequence)
                ).mappings():
                    histories[row["task_id"]].append(row["payload"])
        return [
            materialize_task_events(histories[row["id"]])
            if histories[row["id"]]
            else row["snapshot"]
            for row in rows
        ]

    def list_task_record_page(
        self, owner: str, *, limit: int, before: tuple[datetime, str] | None,
    ) -> tuple[list[dict[str, Any]], tuple[datetime, str] | None]:
        """List current Task records without opening their event trails."""
        tasks = self.tasks
        snapshot = tasks.c.snapshot
        if self.engine.dialect.name == "postgresql":
            compact = snapshot.op("-", return_type=snapshot.type)(
                cast(["events", "activity", "occurrenceIds"], ARRAY(Text)),
            )
        else:
            compact = func.json_remove(snapshot, "$.events", "$.activity", "$.occurrenceIds", type_=snapshot.type)
        position = (tasks.c.updated_at, tasks.c.id)
        statement = select(*position, tasks.c.version, compact.label("snapshot")).where(*live_owned_tasks(tasks, owner))
        if before is not None:
            statement = statement.where(tuple_(*position) < before)
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement.order_by(*(column.desc() for column in position)).limit(limit + 1)).mappings().all()
        page = rows[:limit]
        cursor = (page[-1]["updated_at"], str(page[-1]["id"])) if len(rows) > limit else None
        return [
            compact_task_summary(row["snapshot"], event_count=row["version"], activity_count=row["snapshot"].get("activityCount", 0))
            for row in page
        ], cursor

    def list_tasks_for_session(self, session_id: str) -> list[dict[str, Any]]:
        with store_transaction(self.engine) as conn:
            rows = (
                conn.execute(
                    select(self.tasks.c.snapshot)
                    .join(
                        self.task_sessions,
                        self.task_sessions.c.task_id == self.tasks.c.id,
                    )
                    .where(self.task_sessions.c.session_id == session_id)
                    .order_by(self.tasks.c.id)
                )
                .mappings()
                .all()
            )
            return [
                dict(row["snapshot"])
                for row in rows
                if not row["snapshot"].get("deletedAt")
            ]

    def thread_permission_mode(self, user_id: str, thread_id: str, *, project_id: str | None) -> str:
        """Only an unambiguous, owned Task link in the Thread's scope supplies consent."""
        tasks = self.tasks
        links = self.task_sessions
        statement = select(tasks.c.snapshot["permissionMode"].as_string()).join(
            links, links.c.task_id == tasks.c.id,
        ).where(
            links.c.session_id == thread_id,
            tasks.c.owner_user_id == user_id,
            tasks.c.project_id == project_id,
            tasks.c.deleted_at.is_(None),
            tasks.c.is_routine.is_(False),
        ).limit(2)
        with store_transaction(self.engine) as conn:
            modes = conn.scalars(statement).all()
        return "yolo" if modes == ["yolo"] else DEFAULT_TASK_PERMISSION_MODE

    def thread_tasks(
        self, user_id: str, thread_id: str, *, active_task_id: str | None,
        project_id: str | None, next_steps: list[str],
    ) -> list[dict[str, Any]]:
        """The origin, waiting work, active round, and already adopted suggestions."""
        tasks = self.tasks
        owned = live_owned_tasks(tasks, user_id)
        newest = (tasks.c.updated_at.desc(), tasks.c.id.desc())
        recent = select(tasks.c.id).where(*owned).order_by(*newest).limit(1)
        links = self.task_sessions
        origin_task_id = select(sessions.c.snapshot["originTaskId"].as_string()).where(
            sessions.c.id == thread_id,
        ).scalar_subquery()
        origin = select(tasks.c.id).join(links, links.c.task_id == tasks.c.id).where(
            *owned, links.c.session_id == thread_id,
        ).order_by((cast(tasks.c.id, Text) == origin_task_id).desc().nulls_last(),
                   links.c.created_at, tasks.c.id).limit(1)
        linked_ids = tasks.c.snapshot["linkedSessionIds"]
        if self.engine.dialect.name == "postgresql":
            legacy_link = linked_ids.op("@>")(cast([thread_id], JSONB))
        else:
            items = func.json_each(linked_ids).table_valued("value")
            legacy_link = select(items.c.value).where(items.c.value == thread_id).exists()
        legacy_origin = recent.where(legacy_link)
        named_wait = recent.where(
            tasks.c.is_routine.is_(False), tasks.c.status == "waiting_for_human",
            tasks.c.snapshot["waitingSessionId"].as_string() == thread_id,
        )
        selected = [
            tasks.c.id == func.coalesce(origin.scalar_subquery(), legacy_origin.scalar_subquery()),
            tasks.c.id == named_wait.scalar_subquery(),
        ]
        if active_task_id and not names_no_uuid_row(self.engine, active_task_id):
            selected.append(tasks.c.id == active_task_id)
        if project_id is None or not names_no_uuid_row(self.engine, project_id):
            for title in next_steps:
                choice = recent.where(
                    tasks.c.is_routine.is_(False), tasks.c.project_id == project_id, tasks.c.title == title,
                )
                selected.append(tasks.c.id == choice.scalar_subquery())

        with store_transaction(self.engine) as conn:
            rows = list(conn.execute(select(tasks.c.snapshot, tasks.c.version).where(
                *owned, or_(*selected),
            ).order_by(*newest)).mappings())
            parents = {
                key for row in rows if (key := row["snapshot"].get("sourceRoutineId"))
                and not names_no_uuid_row(self.engine, key)
            } - {row["snapshot"]["id"] for row in rows}
            if parents:
                rows.extend(conn.execute(select(tasks.c.snapshot, tasks.c.version).where(
                    *owned, tasks.c.is_routine.is_(True), tasks.c.id.in_(sorted(parents)),
                ).order_by(*newest)).mappings())
        return [
            compact_task_summary(
                row["snapshot"], event_count=int(row["version"] or 0),
                activity_count=int(row["snapshot"].get("activityCount") or 0),
            ) for row in rows
        ]

    def thread_list_task_links(
        self, session_ids: list[str], user_id: str,
    ) -> tuple[list[dict[str, Any]], set[str]]:
        if not session_ids:
            return [], set()
        tasks, links = self.tasks, self.task_sessions
        parent = tasks.alias("parent_routine")
        waiting_session = tasks.c.snapshot["waitingSessionId"].as_string()
        source_routine = tasks.c.snapshot["sourceRoutineId"].as_string()
        filters = workspace_task_scope(tasks, user_id)
        origin_id = sessions.c.snapshot["originTaskId"].as_string()
        ranked = (
            select(
                links.c.session_id, tasks.c.id.label("task_id"),
                func.row_number().over(
                    partition_by=links.c.session_id,
                    order_by=((cast(tasks.c.id, Text) == origin_id).desc().nulls_last(),
                              links.c.created_at, tasks.c.id),
                ).label("position"),
            )
            .select_from(links.join(tasks, links.c.task_id == tasks.c.id)
                         .join(sessions, sessions.c.id == links.c.session_id))
            .where(links.c.session_id.in_(session_ids), *workspace_task_scope(tasks, user_id, include_deleted=True))
            .subquery()
        )
        linked = (
            select(ranked.c.session_id.label("sessionId"), tasks.c.id, tasks.c.number,
                   tasks.c.title, tasks.c.status, tasks.c.is_routine.label("isRoutine"),
                   source_routine.label("sourceRoutineId"), parent.c.title.label("sourceTitle"),
                   waiting_session.label("waitingSessionId"), tasks.c.deleted_at.label("deletedAt"),
                   ranked.c.position)
            .select_from(ranked.join(tasks, tasks.c.id == ranked.c.task_id))
            .outerjoin(parent, and_(cast(parent.c.id, Text) == source_routine, *live_owned_tasks(parent, user_id)))
            .where(or_(ranked.c.position == 1, tasks.c.deleted_at.is_(None)))
            .order_by(ranked.c.session_id, ranked.c.position)
        )
        named_waits = select(waiting_session).distinct().where(
            *filters, tasks.c.is_routine.is_(False), tasks.c.status == "waiting_for_human",
            waiting_session.in_(session_ids),
        )
        with store_transaction(self.engine) as conn:
            origins: dict[str, dict[str, Any]] = {}
            for row in conn.execute(linked).mappings():
                task = dict(row)
                session_id = str(task["sessionId"])
                if task.pop("position") == 1:
                    origins[session_id] = task
                else:
                    origins[session_id].setdefault("relatedTasks", []).append(task)
            waiting = {str(session_id) for session_id in conn.scalars(named_waits)}
        return list(origins.values()), waiting

    def workspace_task_counts(
        self, owner: str, *, statuses: frozenset[str], project_id: str | None = None,
        team_id: str | None = None, agent_id: str | None = None,
    ) -> tuple[int, int]:
        tasks = self.tasks
        statement = select(func.count(), func.count().filter(tasks.c.status.in_(statuses))).select_from(tasks).where(
            *workspace_task_scope(tasks, owner, project_id=project_id, team_id=team_id, agent_id=agent_id),
        )
        with store_transaction(self.engine) as conn:
            total, active = conn.execute(statement).one()
        return int(total), int(active)

    def list_task_summaries(
        self, *, user_id: str | None = None, limit: int | None = None,
        task_ids: list[str] | None = None, project_id: str | None = None,
        assigned_agent_id: str | None = None, assigned_team_id: str | None = None,
        statuses: frozenset[str] | None = None, scope: str | None = None, computer_id: str | None = None,
        activity_view: bool = False,
    ) -> list[dict[str, Any]]:
        statement = (
            select(
                self.tasks.c.snapshot.label("summary"),
                self.tasks.c.version,
            )
            .where(*live_tasks(self.tasks))
            # The id tiebreaker keeps a page stable when two tasks share an
            # instant; ``ix_tasks_live_recency`` serves this order directly.
            .order_by(self.tasks.c.updated_at.desc(), self.tasks.c.id.desc())
        )
        if user_id is not None:
            statement = statement.where(self.tasks.c.owner_user_id == user_id)
        if task_ids is not None:
            task_ids = [task_id for task_id in task_ids if not names_no_uuid_row(self.engine, task_id)]
            if not task_ids:
                return []
            statement = statement.where(self.tasks.c.id.in_(task_ids))
        if project_id is not None:
            if names_no_uuid_row(self.engine, project_id):
                return []
            statement = statement.where(self.tasks.c.project_id == project_id)
        if computer_id is not None:
            snapshot = self.tasks.c.snapshot
            # The workspace binding wins when it exists. Unbound legacy Tasks
            # are still candidates for the browser's recorded Thread fallback.
            bound = func.coalesce(
                func.nullif(snapshot["workspaceBinding"]["computerId"].as_string(), ""),
                func.nullif(snapshot["computerId"].as_string(), ""),
            )
            statement = statement.where(self.tasks.c.project_id.is_(None), or_(bound == computer_id, bound.is_(None)))
        if assigned_agent_id is not None:
            statement = statement.where(self.tasks.c.assigned_agent_id == assigned_agent_id)
        if assigned_team_id is not None:
            statement = statement.where(self.tasks.c.assigned_team_id == assigned_team_id)
        if statuses is not None:
            statement = statement.where(self.tasks.c.status.in_(statuses))
        if scope == "automations":
            statement = statement.where(or_(
                self.tasks.c.is_routine.is_(True),
                and_(
                    self.tasks.c.status.in_(("assigned", "queued", "running", "waiting_for_human", "review")),
                    func.coalesce(self.tasks.c.snapshot["sourceRoutineId"].as_string(), "") != "",
                ),
            ))
        elif scope in ("board", "issues"):
            statement = statement.where(self.tasks.c.is_routine.is_(False))
            if scope == "board":
                statement = statement.where(func.coalesce(self.tasks.c.snapshot["sourceRoutineId"].as_string(), "") == "")
        if limit is not None:
            statement = statement.limit(max(1, limit))
        if activity_view:
            return self._activity_tasks(statement)
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).mappings().all()
        return [
            {
                **compact_task_summary(
                    row["summary"],
                    event_count=int(row["version"] or 0),
                    activity_count=int(row["summary"].get("activityCount") or 0),
                ),
                **(
                    {"lastActivity": row["summary"]["lastActivity"]}
                    if row["summary"].get("lastActivity")
                    else {}
                ),
            }
            for row in rows
        ]

    def _activity_tasks(self, statement: Any) -> list[dict[str, Any]]:
        # Limit before unpacking JSON. Exclude descriptions, attachments and lastActivity.
        fields = (
            "id", "title", "status", "priority", "ownerUserId", "projectId", "assigneeUserId",
            "assignedAgent", "assignedAgentId", "assignedTeamId", "dueDate", "isRoutine",
            "routineReporting", "routineTriggers", "routineState", "routineNextRunAt",
            "linkedSessionIds", "waitingRequest", "waitingReason", "waitingSessionId",
            "deletedAt", "updatedAt", "createdAt",
        )
        page = statement.add_columns(self.tasks.c.updated_at, self.tasks.c.id).subquery()
        if self.engine.dialect.name == "postgresql":
            document = jsonb_fields(page.c.summary, *fields)
            query = select(*document.c).select_from(page.join(document, true()))
        else:
            # SQLite JSON extraction otherwise turns a Boolean into a JSON number.
            query = select(*(
                (page.c.summary[key].as_boolean() if key == "isRoutine" else page.c.summary[key]).label(key)
                for key in fields
            ))
        with store_transaction(self.engine) as conn:
            rows = conn.execute(query.order_by(page.c.updated_at.desc(), page.c.id.desc())).mappings()
            return [{key: value for key, value in row.items() if value is not None} for row in rows]

    def find_tasks_by_external_refs(self, refs: list[str]) -> list[dict[str, Any]]:
        """Live tasks imported from any of ``refs`` (``externalSource.ref``)."""
        if not refs:
            return []
        with store_transaction(self.engine) as conn:
            rows = conn.execute(
                select(self.tasks.c.snapshot)
                .where(self.tasks.c.external_ref.in_(refs))
                .where(self.tasks.c.deleted_at.is_(None))
            ).mappings().all()
        return [dict(row["snapshot"]) for row in rows]
