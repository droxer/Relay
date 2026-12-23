"""Home and Project dashboard Task queries."""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import (
    Text,
    and_,
    case,
    cast,
    false,
    func,
    or_,
    select,
    tuple_,
    union_all,
)

from ....core.home_tasks import HOME_GROUP_LIMIT, HOME_TASK_FIELDS
from ...engine import store_transaction
from ...sql import names_no_uuid_row
from ...tables.projects import projects
from ..state import TaskStoreState
from ..visibility import live_owned_tasks


class TaskDashboardReads(TaskStoreState):
    def count_home_tasks_needing_attention(self, user_id: str, snoozed: dict[str, str]) -> int:
        tasks = self.tasks
        statement = (
            select(func.count())
            .select_from(tasks)
            .where(
                *live_owned_tasks(tasks, user_id),
                func.coalesce(tasks.c.assignee_user_id, tasks.c.owner_user_id) == user_id,
                tasks.c.is_routine.is_(False),
                tasks.c.status.in_(("review", "waiting_for_human")),
            )
        )
        statement = statement.where(self._home_unsnoozed(snoozed))
        with store_transaction(self.engine) as conn:
            return int(conn.scalar(statement) or 0)

    def _home_unsnoozed(self, snoozed: dict[str, str]) -> Any:
        stamp = func.coalesce(self.tasks.c.snapshot["updatedAt"].as_string(), "")
        positions = [(key, value) for key, value in snoozed.items() if "\x00" not in key and "\x00" not in value]
        return tuple_(cast(self.tasks.c.id, Text), stamp).not_in(positions) if positions else True

    def home_tasks(
        self,
        user_id: str,
        today: date,
        snoozed: dict[str, str],
    ) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any] | None, int]:
        """Bound each Home panel independently; counts cover the full collection."""
        tasks = self.tasks
        snapshot = tasks.c.snapshot
        scope = live_owned_tasks(tasks, user_id)
        personal = func.coalesce(tasks.c.assignee_user_id, tasks.c.owner_user_id) == user_id
        project_counts = (
            select(
                tasks.c.project_id,
                tasks.c.status,
                tasks.c.is_routine,
                func.count().label("total"),
                func.max(tasks.c.snapshot["updatedAt"].as_string()).label("updated_at"),
            )
            .where(*scope, tasks.c.project_id.is_not(None))
            .group_by(
                tasks.c.project_id,
                tasks.c.status,
                tasks.c.is_routine,
            )
            .order_by(tasks.c.project_id, tasks.c.status, tasks.c.is_routine)
        )

        created = snapshot["createdAt"].as_string()
        issue = tasks.c.is_routine.is_(False)
        active = (*scope, personal, issue, tasks.c.status.not_in(("done", "cancelled")))
        waiting = (
            select(func.count())
            .select_from(tasks)
            .where(
                *active,
                tasks.c.status.in_(("assigned", "queued")),
            )
            .scalar_subquery()
        )
        intake = (
            select(
                func.count().label("count"),
                func.min(created).label("first"),
                func.max(created).label("last"),
                waiting.label("waiting"),
            )
            .select_from(tasks)
            .where(
                *active,
                tasks.c.project_id.is_(None),
                func.coalesce(snapshot["computerId"].as_string(), "") == "",
                func.coalesce(snapshot["sourceRoutineId"].as_string(), "") == "",
            )
        )
        recent = (tasks.c.updated_at.desc(), tasks.c.id.desc())
        oldest = (tasks.c.updated_at, tasks.c.id)
        unsnoozed = self._home_unsnoozed(snoozed)
        scheduled = snapshot["scheduledFor"].as_string()
        prerequisite = tasks.alias("prerequisite")
        edges = self.task_prerequisites
        waiting_on = (
            select(edges.c.task_id)
            .join(
                prerequisite,
                prerequisite.c.id == edges.c.prerequisite_task_id,
            )
            .where(
                edges.c.task_id == tasks.c.id,
                prerequisite.c.deleted_at.is_(None),
                prerequisite.c.status != "done",
            )
            .exists()
        )
        writable_project = (
            select(projects.c.id)
            .where(
                projects.c.id == tasks.c.project_id,
                projects.c.archived_at.is_(None),
                projects.c.enabled.is_(True),
            )
            .exists()
        )
        issue_ids = select(tasks.c.id).where(*active)
        ready = issue_ids.where(
            tasks.c.status.in_(("assigned", "backlog")),
            writable_project,
            ~waiting_on,
            func.coalesce(snapshot["sourceRoutineId"].as_string(), "") == "",
            or_(
                tasks.c.assigned_agent_id.is_not(None),
                tasks.c.assigned_team_id.is_not(None),
                func.coalesce(snapshot["assignedWorkflowId"].as_string(), "") != "",
            ),
            snapshot["workspaceWaiting"].as_string().is_(None),
            snapshot["dispatchClaim"].as_string().is_(None),
            snapshot["dispatchOutcome"]["state"].as_string().is_distinct_from("queued"),
        ).order_by(
            tasks.c.priority != "high",
            tasks.c.priority == "low",
            tasks.c.due_date.asc().nulls_last(),
            tasks.c.created_at,
            tasks.c.id,
        )
        # A local calendar day can start on the previous UTC day.
        earliest_automation = date.fromordinal(max(1, today.toordinal() - 1))
        groups = (
            issue_ids.where(tasks.c.status.in_(("review", "waiting_for_human")), unsnoozed).order_by(*oldest),
            issue_ids.where(tasks.c.status == "blocked", unsnoozed).order_by(*oldest),
            issue_ids.where(tasks.c.due_date < today, unsnoozed).order_by(tasks.c.due_date, tasks.c.id),
            issue_ids.where(tasks.c.due_date >= today).order_by(tasks.c.due_date, tasks.c.id),
            issue_ids.where(
                scheduled >= today.isoformat(), snapshot["startedAt"].as_string().is_(None), tasks.c.status != "review"
            ).order_by(scheduled, tasks.c.id),
            issue_ids.where(waiting_on, tasks.c.status != "blocked").order_by(*recent),
            ready,
            select(tasks.c.id)
            .where(
                *scope,
                personal,
                tasks.c.is_routine.is_(True),
                tasks.c.routine_state == "active",
                tasks.c.status != "done",
                tasks.c.routine_next_run_at >= datetime.combine(earliest_automation, datetime.min.time(), UTC),
            )
            .order_by(tasks.c.routine_next_run_at, tasks.c.id),
        )
        candidate_ids = union_all(*(select(group.limit(HOME_GROUP_LIMIT).subquery().c.id) for group in groups))
        fields = (HOME_TASK_FIELDS - {"waitingOn", "waitingOnSummaries", "awaiting"}) | {
            "waitingReason",
            "waitingRequest",
            "waitingSessionId",
        }
        read = select(*(snapshot[key].label(key) for key in sorted(fields)))
        candidates = read.where(tasks.c.id.in_(candidate_ids)).order_by(*recent)
        finished = (
            read.where(*scope, personal, tasks.c.status == "done", issue)
            .order_by(
                func.coalesce(snapshot["finishedAt"].as_string(), snapshot["updatedAt"].as_string()).desc(),
                *recent,
            )
            .limit(5)
        )

        summaries: dict[str, Any] = {}
        with store_transaction(self.engine) as conn:
            rows = [
                {key: value for key, value in row.items() if value is not None}
                for statement in (candidates, finished)
                for row in conn.execute(statement).mappings()
            ]
            untriaged = conn.execute(intake).mappings().one()
            for row in conn.execute(project_counts).mappings():
                summary = summaries.setdefault(
                    row["project_id"],
                    {
                        "total": 0,
                        "progress": dict.fromkeys(("done", "review", "running", "blocked"), 0),
                        "updatedAt": "",
                    },
                )
                summary["updatedAt"] = max(summary["updatedAt"], row["updated_at"] or "")
                if not row["is_routine"]:
                    summary["total"] += row["total"]
                    if row["status"] in summary["progress"]:
                        summary["progress"][row["status"]] = row["total"]
        return (
            rows,
            summaries,
            (
                {
                    "count": untriaged["count"],
                    "firstCreatedAt": untriaged["first"],
                    "lastCreatedAt": untriaged["last"],
                }
                if untriaged["count"]
                else None
            ),
            int(untriaged["waiting"]),
        )

    def project_dashboard(self, user_id: str, project_id: str, today: date) -> dict[str, Any]:
        tasks = self.tasks
        snapshot = tasks.c.snapshot
        scope = [
            *live_owned_tasks(tasks, user_id),
            tasks.c.is_routine.is_(False),
            func.coalesce(snapshot["sourceRoutineId"].as_string(), "") == "",
            false() if names_no_uuid_row(self.engine, project_id) else tasks.c.project_id == project_id,
        ]
        opened = tasks.c.status.not_in(("done", "cancelled"))
        blocked = tasks.c.status == "blocked"
        overdue = and_(opened, tasks.c.due_date < today)
        active = and_(
            opened,
            or_(
                func.coalesce(snapshot["startedAt"].as_string(), "") != "",
                tasks.c.status.in_(("running", "review", "waiting_for_human")),
            ),
        )
        done = func.coalesce(snapshot["workflowStage"].as_string(), tasks.c.status) == "done"
        attention = or_(blocked, overdue)
        stats = (
            select(
                func.count().label("total"),
                func.count().filter(opened).label("open"),
                func.count().filter(active).label("active"),
                func.count().filter(blocked).label("blocked"),
                func.count().filter(overdue).label("overdue"),
                func.count().filter(done).label("done"),
                func.count().filter(attention).label("attention"),
                func.count().filter(tasks.c.status.in_(("assigned", "queued", "running"))).label("live"),
            )
            .select_from(tasks)
            .where(*scope)
        )
        blocker_preview = case((blocked, func.substr(snapshot["blockerReason"].as_string(), 1, 240)))
        read = (
            select(
                tasks.c.id,
                tasks.c.number,
                tasks.c.title,
                tasks.c.status,
                tasks.c.due_date,
                blocker_preview.label("blocker_reason"),
            )
            .where(
                *scope,
                attention,
            )
            .order_by(
                case((blocked, 0), else_=1),
                case((~blocked, tasks.c.due_date)),
                tasks.c.updated_at.desc(),
                tasks.c.id.desc(),
            )
            .limit(5)
        )
        with store_transaction(self.engine) as conn:
            counts = conn.execute(stats).mappings().one()
            rows = conn.execute(read).mappings().all() if counts["attention"] else []
        return {
            "metrics": {key: counts[key] for key in ("total", "active", "blocked", "overdue", "done")},
            "openTaskCount": counts["open"],
            "attentionTotal": counts["attention"],
            "hasQueuedOrRunning": counts["live"] > 0,
            "attention": [
                {
                    "task": {
                        "id": row["id"],
                        "number": row["number"],
                        "title": row["title"],
                        "dueDate": row["due_date"],
                        "isRoutine": False,
                        **({"blockerReason": row["blocker_reason"]} if row["blocker_reason"] else {}),
                    },
                    "reason": "blocked" if row["status"] == "blocked" else "overdue",
                    "overdue": bool(row["due_date"] and row["due_date"] < today),
                }
                for row in rows
            ],
        }
