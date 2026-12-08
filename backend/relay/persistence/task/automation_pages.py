"""Select Automation facets and numbered pages in the database."""

from __future__ import annotations

from typing import Any

from sqlalchemy import Connection, Text, and_, case, cast, false, func, literal, literal_column, or_, select, true
from sqlalchemy.sql.expression import Exists

from ...automations.model import triggers_of
from ...core.automation_listing import (
    AUTOMATION_LIST_STATES,
    RUNNING_OCCURRENCE_STATUSES,
    AutomationListRequest,
    is_one_off,
)
from ...core.task_listing import task_list_text_order
from .. import sql
from ..engine import store_transaction
from ..tables.agents import agents
from ..tables.projects import projects
from ..tables.tasks import AUTOMATION_DIRECTORY_LIVE
from ..tables.teams import teams
from .computer_scope import bound_computer, effective_computer
from .state import TaskStoreState

_PAGE_SIZE = 25
_UNPLACED_PAGE_SIZE = 10
_LIVE_STATES = ("assigned", "queued", "running")


def _page(total: int, requested: int, size: int) -> dict[str, int]:
    return {"page": min(requested, max(1, (total + size - 1) // size)), "total": total}


def _array(conn: Connection, expression: Any, *, objects: bool = False) -> tuple[Any, Any, Any]:
    if conn.dialect.name == "postgresql":
        if objects:
            from_fn = func.jsonb_array_elements(expression)
        else:
            from_fn = func.jsonb_array_elements_text(expression)
        elements = from_fn.table_valued("value", with_ordinality="position").render_derived()
        return elements, elements.c.value, elements.c.position
    elements = func.json_each(expression).table_valued("value", "key")
    return elements, elements.c.value, elements.c.key


def _tag_fields(conn: Connection, column: Any) -> tuple[Any, Any]:
    if conn.dialect.name == "postgresql":
        return column.op("->>")("key"), column.op("->>")("label")
    return func.json_extract(column, "$.key"), func.json_extract(column, "$.label")


def _tags(conn: Connection, scope: Any) -> list[str]:
    rows = scope.c
    tags, item, position = _array(conn, rows.listing["tags"], objects=True)
    key, label = _tag_fields(conn, item)
    ranked = select(
        label.label("label"), rows.updated, rows.id, position.label("position"),
        func.row_number().over(partition_by=key, order_by=(rows.updated.desc(), rows.id.desc(), position)).label("rank"),
    ).select_from(scope.join(tags, true())).subquery()
    return list(conn.scalars(select(ranked.c.label).where(ranked.c.rank == 1).order_by(
        ranked.c.updated.desc(), ranked.c.id.desc(), ranked.c.position,
    )))


def _matches(conn: Connection, rows: Any, request: AutomationListRequest) -> Any:
    filters = []
    if any("\x00" in value for value in (request.agent, request.assignee, request.search, request.tag)):
        return false()
    if request.agent:
        filters.append(cast(rows.agent_id, Text) == request.agent)
    if request.assignee:
        assignee = func.coalesce(func.nullif(cast(rows.assignee, Text), ""), request.owner)
        filters.append(func.lower(assignee).contains(request.assignee, autoescape=True))
    if request.search:
        filters.append(rows.listing["search"].as_string().contains(request.search, autoescape=True))
    if request.tag:
        tags, item, _ = _array(conn, rows.listing["tags"], objects=True)
        key, _ = _tag_fields(conn, item)
        filters.append(select(1).select_from(tags).where(key == request.tag).exists())
    if request.trigger:
        kinds, kind, _ = _array(conn, rows.listing["kinds"])
        query = select(1).select_from(kinds)
        filters.append(~query.exists() if request.trigger == "none" else query.where(kind == request.trigger).exists())
    return and_(true(), *filters)


def _order(conn: Connection, rows: Any, sort: str) -> list[Any]:
    base = [case((rows.routine_state == "active", 0), else_=1), rows.next_run.asc().nulls_last(),
            rows.updated.desc(), rows.id.desc()]
    key = sort.lstrip("-")
    if not key:
        return base
    collation = "C" if conn.dialect.name == "postgresql" else "BINARY"
    match key:
        case "title":
            column = rows.listing["title"].as_string().collate(collation)
        case "priority":
            column = case({"high": 0, "normal": 1, "low": 2}, value=rows.priority, else_=3)
        case "assignee":
            column = rows.assignee_order.collate(collation)
        case _:
            column = rows.next_run
    return [(column.desc() if sort.startswith("-") else column.asc()).nulls_last(), *base]


class TaskAutomationPages(TaskStoreState):
    def _occurrence_exists(
        self, owner: str, automation_id: Any, statuses: tuple[str, ...], *,
        project_id: str | None = None, standalone: bool = False,
    ) -> Exists:
        runs = self.tasks.alias("occurrences")
        # Some older/manual records have no ledger link; their saved parent
        # was previously the only way they could appear on the directory.
        parent = or_(
            runs.c.automation_id == automation_id,
            and_(runs.c.automation_id.is_(None),
                 runs.c.snapshot["sourceRoutineId"].as_string() == cast(automation_id, Text)),
        )
        filters = [runs.c.project_id == project_id] if project_id or standalone else []
        return select(1).select_from(runs).where(
            parent, runs.c.owner_user_id == owner, runs.c.deleted_at.is_(None),
            runs.c.is_routine.is_(False), runs.c.status.in_(statuses), *filters,
        ).exists()

    def _completed_occurrence(self, owner: str, automation_id: Any) -> Exists:
        runs = self.tasks.alias("completed_occurrences")
        return select(1).where(
            runs.c.automation_id == automation_id, runs.c.owner_user_id == owner,
            runs.c.deleted_at.is_(None), runs.c.status == "done",
        ).exists()

    def _automation_scope(self, conn: Connection, request: AutomationListRequest) -> Any:
        tasks = self.tasks
        rows = tasks.c
        listing = rows.automation_listing
        relation = tasks.outerjoin(projects, projects.c.id == rows.project_id)
        scope = or_(rows.project_id.is_(None), projects.c.id.is_not(None))
        columns = [
            rows.id, rows.title, rows.priority, rows.routine_state, rows.updated_at.label("updated"),
            rows.routine_next_run_at.label("next_run"), rows.assignee_user_id.label("assignee"),
            rows.assigned_agent_id.label("agent_id"), listing.label("listing"),
        ]
        if request.project_id:
            scope = rows.project_id == request.project_id
        elif request.computer_id:
            bound = bound_computer(rows.snapshot)
            scope = and_(rows.project_id.is_(None), or_(bound == request.computer_id, bound.is_(None)))
            columns.extend([rows.snapshot["computerId"].as_string().label("computer"),
                            effective_computer(conn, request.owner, rows.snapshot, bound).label("effective")])
        if request.sort.lstrip("-") == "assignee":
            relation = relation.outerjoin(agents, and_(
                agents.c.id == rows.assigned_agent_id, agents.c.supervisor_user_id == request.owner,
                agents.c.enabled.is_(True), agents.c.deleted_at.is_(None),
            )).outerjoin(teams, and_(
                teams.c.id == rows.assigned_team_id, teams.c.owner_user_id == request.owner, teams.c.deleted_at.is_(None),
            ))
            columns.append(case(
                (rows.assigned_team_id.is_not(None), case(
                    (teams.c.name != "", teams.c.name_order), else_=_label_order(request.missing_team),
                )),
                (rows.assigned_agent_id.is_not(None), case(
                    (agents.c.display_name != "", agents.c.display_name_order), else_=_label_order(request.missing_agent),
                )),
                (func.coalesce(rows.snapshot["assignedWorkflowId"].as_string(), "") != "", _label_order(request.workflow)),
                # Assigned runtime names are stable ASCII protocol values.
                else_=func.coalesce(func.lower(func.nullif(rows.assigned_agent, "")), _label_order(request.unassigned)),
            ).label("assignee_order"))
        runs = self.tasks.alias("live_occurrences")
        parent = func.coalesce(cast(runs.c.automation_id, Text), runs.c.snapshot["sourceRoutineId"].as_string())
        statuses = select(
            parent.label("parent"),
            func.count().filter(runs.c.status.in_(_LIVE_STATES)).label("live"),
            func.count().filter(runs.c.status.in_(RUNNING_OCCURRENCE_STATUSES)).label("running"),
        ).where(runs.c.owner_user_id == request.owner, literal_column(AUTOMATION_DIRECTORY_LIVE))
        if request.project_id or request.computer_id:
            statuses = statuses.where(runs.c.project_id == (request.project_id or None))
        flags = statuses.group_by(parent).subquery()
        relation = relation.outerjoin(flags, flags.c.parent == cast(rows.id, Text))
        live = func.coalesce(flags.c.live, 0) > 0
        running = func.coalesce(flags.c.running, 0) > 0
        completed = self._completed_occurrence(request.owner, rows.id)
        kinds, kind, _ = _array(conn, listing["kinds"])
        listening = select(1).select_from(kinds).where(kind != "schedule").exists()
        state = case(
            (running, "running"),
            (rows.routine_state.is_distinct_from("active"), "paused"),
            (and_(rows.routine_next_run_at.is_(None), listening), "listening"),
            (and_(rows.routine_next_run_at.is_(None), listing["oneOff"].as_boolean(), completed), "completed"),
            (or_(~listing["hasTriggers"].as_boolean(),
                 and_(rows.routine_next_run_at.is_(None), listing["onlyOnce"].as_boolean())), "on_demand"),
            (rows.routine_next_run_at <= request.now, "due"),
            else_="scheduled",
        )
        return select(*columns, live.label("live"), state.label("state")).select_from(relation).where(
            rows.owner_user_id == request.owner, rows.deleted_at.is_(None), rows.is_routine.is_(True), scope,
        ).cte("automation_scope")

    def automation_page(self, request: AutomationListRequest) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        if request.project_id and sql.names_no_uuid_row(self.engine, request.project_id):
            return [], _metadata()
        with store_transaction(self.engine) as conn:
            scope = self._automation_scope(conn, request)
            metadata = _metadata()
            if request.computer_id:
                unplaced = select(scope.c.id, scope.c.title).where(
                    func.coalesce(scope.c.computer, "") == "",
                    or_(scope.c.effective == request.computer_id, scope.c.effective.is_(None)),
                )
                total = conn.scalar(select(func.count()).select_from(unplaced.subquery())) or 0
                page = _page(total, request.unplaced_page, _UNPLACED_PAGE_SIZE)
                items = conn.execute(unplaced.order_by(scope.c.updated.desc(), scope.c.id.desc()).offset(
                    (page["page"] - 1) * _UNPLACED_PAGE_SIZE,
                ).limit(_UNPLACED_PAGE_SIZE)).mappings()
                metadata["unplaced"] = {**page, "tasks": [dict(item) for item in items]}
                scope = select(scope).where(scope.c.effective == request.computer_id).subquery()
            rows = scope.c
            matches = _matches(conn, rows, request)
            stats = conn.execute(select(
                rows.state, func.count().label("total"), func.count().filter(rows.live).label("live"),
                func.count().filter(matches).label("matches"),
            ).select_from(scope).group_by(rows.state)).mappings().all()
            counts = dict.fromkeys(AUTOMATION_LIST_STATES, 0)
            counts.update({row["state"]: row["matches"] for row in stats})
            automation_count = sum(row["total"] for row in stats)
            total = counts[request.state] if request.state else sum(counts.values())
            page = _page(total, request.page, _PAGE_SIZE)
            filters = [matches, rows.state == request.state] if request.state else [matches]
            visible = select(rows.id, rows.state).where(*filters).order_by(*_order(conn, rows, request.sort)).offset(
                (page["page"] - 1) * _PAGE_SIZE,
            ).limit(_PAGE_SIZE).cte("visible_automations")
            tasks = self.tasks.c
            records = conn.execute(select(
                tasks.snapshot, tasks.version, visible.c.id, visible.c.state,
            ).join(visible, visible.c.id == tasks.id).join(scope, rows.id == visible.c.id).order_by(
                *_order(conn, rows, request.sort),
            )).mappings().all() if total else []
            metadata.update(
                automationCount=automation_count, counts=counts, tags=_tags(conn, scope) if automation_count else [],
                page=page, states={row["id"]: row["state"] for row in records}, hasLiveRuns=any(row["live"] for row in stats),
            )
        return [{**row["snapshot"], "eventCount": row["version"]} for row in records], metadata

    def automation_record_context(self, owner: str, task: dict[str, Any]) -> dict[str, Any]:
        tasks = self.tasks.c
        parent_id = task.get("sourceRoutineId")
        if not task.get("isRoutine") and (not parent_id or sql.names_no_uuid_row(self.engine, parent_id)):
            return {}
        with store_transaction(self.engine) as conn:
            if task.get("isRoutine"):
                key = literal(task["id"], type_=tasks.id.type)
                live = self._occurrence_exists(owner, key, RUNNING_OCCURRENCE_STATUSES)
                context = {"hasRunningOccurrence": bool(conn.scalar(select(live)))}
                if task.get("routineState") == "active" and not task.get("routineNextRunAt") and is_one_off(triggers_of(task)):
                    context["hasCompletedOccurrence"] = bool(conn.scalar(select(self._completed_occurrence(owner, key))))
                return context
            parent = conn.execute(select(tasks.id, tasks.title).where(
                tasks.id == parent_id, tasks.owner_user_id == owner,
                tasks.deleted_at.is_(None), tasks.is_routine.is_(True),
            )).mappings().first()
            return {"routineParent": dict(parent)} if parent else {}


def _label_order(value: str) -> str | None:
    return task_list_text_order(value.strip()) if value.strip() else None


def _metadata() -> dict[str, Any]:
    return {"automationCount": 0, "counts": dict.fromkeys(AUTOMATION_LIST_STATES, 0), "tags": [],
            "page": _page(0, 1, _PAGE_SIZE), "states": {}, "hasLiveRuns": False}
