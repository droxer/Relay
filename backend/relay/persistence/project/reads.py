"""Project directory, membership, dashboard and workspace queries."""

from __future__ import annotations

from collections.abc import Collection
from datetime import UTC, date, tzinfo
from itertools import batched
from typing import Any

from sqlalchemy import (
    and_,
    case,
    func,
    or_,
    select,
)

from ...core.project_directory import PROJECT_DIRECTORY_FIELDS
from ...core.project_roles import member_with_agent_role, project_with_manager
from ...core.reporting_period import range_utc_bounds
from ...core.workspace_layout import LINKED_WORKSPACE_PREFIX
from ..db_time import format_db_time
from ..engine import store_transaction
from ..sql import names_no_uuid_row
from ..tables import projects as projects_tables
from ..tables.agents import agents as agents_table
from ..tables.sessions import sessions as sessions_table
from ..tables.tasks import tasks as tasks_table


class ProjectReads:
    engine: Any
    projects = projects_tables.projects
    members = projects_tables.members

    def get_project(self, project_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        if names_no_uuid_row(self.engine, project_id):
            return None
        statement = select(self.projects.c.snapshot).where(self.projects.c.id == project_id)
        if for_update:
            statement = statement.with_for_update()
        with store_transaction(self.engine) as conn:
            row = conn.execute(statement).mappings().first()
            if not row:
                return None
            (project,) = self._with_agent_roles(conn, [project_with_manager(dict(row["snapshot"]))])
            return project

    def list_projects(
        self,
        owner_user_id: str | None = None,
        *,
        include_archived: bool = False,
        project_ids: Collection[str] | None = None,
        computer_id: str | None = None,
    ) -> list[dict[str, Any]]:
        statement = select(self.projects.c.snapshot)
        if owner_user_id is not None:
            statement = statement.where(self.projects.c.owner_user_id == owner_user_id)
        if not include_archived:
            statement = statement.where(self.projects.c.archived_at.is_(None))
        if computer_id is not None:
            statement = statement.where(self.projects.c.computer_id == computer_id)
        if project_ids is not None:
            project_ids = {key for key in project_ids if not names_no_uuid_row(self.engine, key)}
            if not project_ids:
                return []
        with store_transaction(self.engine) as conn:
            rows = (
                conn.execute(statement).mappings().all()
                if project_ids is None
                else [
                    row
                    for batch in batched(sorted(project_ids), 500, strict=False)
                    for row in conn.execute(statement.where(self.projects.c.id.in_(batch))).mappings()
                ]
            )
            records = self._with_agent_roles(conn, [project_with_manager(dict(row["snapshot"])) for row in rows])
        return sorted(records, key=lambda project: (project["name"].casefold(), project["id"]))

    def _with_agent_roles(self, conn: Any, records: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # Project history keeps its recorded roster. Live reads project current
        # Agent identity onto a copy and leave the event snapshots untouched.
        agent_ids = {member["agentId"] for project in records for member in project["members"]}
        if not agent_ids:
            return records
        agents = agents_table.c
        statement = select(
            agents.id,
            agents.supervisor_user_id,
            agents.snapshot["defaultRole"].as_string(),
            agents.snapshot["roleLevel"].as_string(),
        )
        profiles = {
            (str(owner_id), str(agent_id)): (role or "implementer", level)
            for batch in batched(
                sorted(agent_id for agent_id in agent_ids if not names_no_uuid_row(self.engine, agent_id)),
                500,
                strict=False,
            )
            for agent_id, owner_id, role, level in conn.execute(statement.where(agents.id.in_(batch)))
        }
        return [
            {
                **project,
                "members": [
                    member_with_agent_role(member, *profile)
                    if (profile := profiles.get((project["ownerUserId"], member["agentId"])))
                    else member
                    for member in project["members"]
                ],
            }
            for project in records
        ]

    def list_project_directory(self, owner_user_id: str) -> list[dict[str, Any]]:
        """Read directory metadata and roster roles without transferring Project text or proposals."""
        projects, members = self.projects, self.members
        snapshot = projects.c.snapshot
        suggestions = snapshot["contextSuggestions"]
        setup = snapshot["setup"]
        proposal = setup["proposal"]
        proposed_tasks = proposal["tasks"]
        agents = agents_table.c
        historical_level = snapshot["members"].op("->")(members.c.position)["roleLevel"].as_string()
        role = case(
            (agents.id.is_(None), members.c.role),
            else_=func.coalesce(agents.snapshot["defaultRole"].as_string(), "implementer"),
        )
        role_level = case((agents.id.is_(None), historical_level), else_=agents.snapshot["roleLevel"].as_string())
        setup_fields = ("state", "mode", "threadId")
        fields = tuple(key for key in PROJECT_DIRECTORY_FIELDS if key != "managerAgentId")
        with store_transaction(self.engine) as conn:
            suggestion_count: Any
            proposed_task_count: Any
            if conn.dialect.name == "postgresql":
                suggestion_count = case(
                    (func.jsonb_typeof(suggestions) == "array", func.jsonb_array_length(suggestions)),
                    else_=0,
                )
                proposed_task_count = case(
                    (func.jsonb_typeof(proposed_tasks) == "array", func.jsonb_array_length(proposed_tasks)),
                    else_=0,
                )
            else:
                suggestion_count = func.coalesce(func.json_array_length(suggestions), 0)
                proposed_task_count = func.coalesce(func.json_array_length(proposed_tasks), 0)
            statement = (
                select(
                    *(snapshot[key].label(key) for key in fields),
                    suggestion_count.label("suggestion_count"),
                    setup.as_string().not_in(("", "{}")).label("has_setup"),
                    proposal.as_string().not_in(("", "{}")).label("has_proposal"),
                    proposed_task_count.label("proposed_task_count"),
                    *(setup[key].label(f"setup_{key}") for key in setup_fields),
                    members.c.agent_id,
                    role.label("role"),
                    role_level.label("member_role_level"),
                    members.c.enabled.label("member_enabled"),
                )
                .select_from(
                    projects.outerjoin(members, members.c.project_id == projects.c.id).outerjoin(
                        agents_table,
                        (agents.id == members.c.agent_id) & (agents.supervisor_user_id == projects.c.owner_user_id),
                    )
                )
                .where(
                    projects.c.owner_user_id == owner_user_id,
                )
                .order_by(projects.c.name_key, projects.c.id, members.c.position)
            )
            directory: dict[str, dict[str, Any]] = {}
            for row in conn.execute(statement).mappings():
                project_id = row["id"]
                project = directory.get(project_id)
                if project is None:
                    project = {
                        key: row[key]
                        for key in fields
                        if row[key] is not None or key in ("botAgentId", "managerThreadId")
                    }
                    project.update(view="directory", members=[])
                    if row["suggestion_count"]:
                        project["contextSummary"] = {"suggestionCount": row["suggestion_count"]}
                    if row["has_setup"]:
                        project["setupSummary"] = {
                            **{key: row[f"setup_{key}"] for key in setup_fields if row[f"setup_{key}"] is not None},
                            "hasProposal": bool(row["has_proposal"]),
                            **({"proposedTaskCount": row["proposed_task_count"]} if row["has_proposal"] else {}),
                        }
                    directory[project_id] = project
                if row["agent_id"] is not None:
                    member = {"agentId": row["agent_id"], "role": row["role"], "enabled": row["member_enabled"]}
                    if row["member_role_level"] is not None:
                        member["roleLevel"] = row["member_role_level"]
                    project["members"].append(member)
        return [project_with_manager(project) for project in directory.values()]

    def live_owned_project_ids(self, owner_user_id: str, project_ids: Collection[str]) -> set[str]:
        """Check ownership and archive state using only the requested Project IDs."""
        ids = [project_id for project_id in set(project_ids) if not names_no_uuid_row(self.engine, project_id)]
        if not ids:
            return set()
        columns = self.projects.c
        statement = select(columns.id).where(columns.owner_user_id == owner_user_id, columns.archived_at.is_(None))
        with store_transaction(self.engine) as conn:
            return {
                str(key)
                for batch in batched(ids, 500, strict=False)
                for key in conn.scalars(statement.where(columns.id.in_(batch)))
            }

    def agent_has_active_project(self, agent_id: str, *, exclude_computer_id: str | None = None) -> bool:
        if names_no_uuid_row(self.engine, agent_id):
            return False
        columns, members = self.projects.c, self.members.c
        statement = (
            select(columns.id)
            .join_from(
                self.members,
                self.projects,
                members.project_id == columns.id,
            )
            .where(members.agent_id == agent_id, columns.archived_at.is_(None))
        )
        if exclude_computer_id is not None:
            statement = statement.where(columns.computer_id != exclude_computer_id)
        with store_transaction(self.engine) as conn:
            return conn.scalar(statement.limit(1)) is not None

    def workflow_projects(
        self,
        owner_user_id: str,
        computer_id: str | None,
        linked_ids: Collection[str],
    ) -> list[tuple[str, str, bool]]:
        columns = self.projects.c
        eligible = (columns.computer_id == computer_id) & columns.enabled & columns.archived_at.is_(None)
        valid_links = [project_id for project_id in linked_ids if not names_no_uuid_row(self.engine, project_id)]
        statement = (
            select(columns.id, columns.name, eligible)
            .where(
                columns.owner_user_id == owner_user_id,
                or_(eligible, columns.id.in_(valid_links)),
            )
            .order_by(columns.name_key, columns.id)
        )
        with store_transaction(self.engine) as conn:
            return [(str(project_id), name, available) for project_id, name, available in conn.execute(statement)]

    def list_project_index(self, owner_user_id: str) -> list[dict[str, Any]]:
        columns = self.projects.c
        member_count = select(func.count()).where(self.members.c.project_id == columns.id).scalar_subquery()
        statement = (
            select(
                columns.id,
                columns.name,
                columns.enabled,
                columns.event_version,
                columns.archived_at,
                member_count.label("member_count"),
            )
            .where(columns.owner_user_id == owner_user_id)
            .order_by(columns.name_key, columns.id)
        )
        with store_transaction(self.engine) as conn:
            return [
                {
                    "id": str(row.id),
                    "name": row.name,
                    "enabled": row.enabled,
                    "version": row.event_version,
                    "memberCount": row.member_count,
                    **({"archivedAt": format_db_time(row.archived_at)} if row.archived_at else {}),
                }
                for row in conn.execute(statement)
            ]

    def dashboard_project_metrics(
        self,
        *,
        date_range: tuple[date, date] | None = None,
        zone: tzinfo = UTC,
        all_time: bool = False,
    ) -> dict[str, int]:
        """Aggregate project inventory and range activity without reading snapshots."""
        columns = self.projects.c
        live = columns.archived_at.is_(None)
        session_filters: list[Any] = [sessions_table.c.project_id == columns.id]
        task_filters: list[Any] = [
            tasks_table.c.project_id == columns.id,
            tasks_table.c.deleted_at.is_(None),
            tasks_table.c.is_routine.is_(False),
        ]
        created_in_range: Any = live
        if date_range is not None and not all_time:
            start_at, end_at = range_utc_bounds(date_range, zone)
            created_in_range = and_(live, columns.created_at >= start_at, columns.created_at < end_at)
            session_filters.extend([sessions_table.c.created_at >= start_at, sessions_table.c.created_at < end_at])
            task_filters.extend([tasks_table.c.created_at >= start_at, tasks_table.c.created_at < end_at])
        has_activity = or_(
            select(sessions_table.c.id).where(*session_filters).exists(),
            select(tasks_table.c.id).where(*task_filters).exists(),
        )
        statement = select(
            func.sum(case((live, 1), else_=0)).label("total"),
            func.sum(case((and_(live, columns.enabled.is_(True)), 1), else_=0)).label("enabled"),
            func.sum(case((and_(live, columns.enabled.is_(False)), 1), else_=0)).label("disabled"),
            func.sum(case((columns.archived_at.is_not(None), 1), else_=0)).label("archived"),
            func.sum(case((created_in_range, 1), else_=0)).label("created"),
            func.sum(case((and_(live, has_activity), 1), else_=0)).label("active_in_range"),
        ).select_from(self.projects)
        with store_transaction(self.engine) as conn:
            row = conn.execute(statement).mappings().one()
        return {
            "total": int(row["total"] or 0),
            "enabled": int(row["enabled"] or 0),
            "disabled": int(row["disabled"] or 0),
            "archived": int(row["archived"] or 0),
            "created": int(row["created"] or 0),
            "activeInRange": int(row["active_in_range"] or 0),
        }

    def list_linked_workspaces(self, computer_id: str) -> list[dict[str, str]]:
        """Every linked directory on one computer, archived projects included,
        in the shape the daemon's registration response carries."""
        projects = self.projects.c
        statement = select(
            projects.snapshot["workspaceSubpath"].as_string().label("workspaceSubpath"),
            projects.snapshot["workspaceHostPath"].as_string().label("hostPath"),
        ).where(
            projects.computer_id == computer_id,
            projects.workspace_subpath.startswith(LINKED_WORKSPACE_PREFIX),
        )
        with store_transaction(self.engine) as conn:
            rows = [dict(row) for row in conn.execute(statement).mappings() if row["hostPath"]]
        return sorted(rows, key=lambda link: link["workspaceSubpath"])
