"""Stable Thread numbering from the first occurrence link in the Automation log."""

from sqlalchemy import Connection, func, insert, literal, select

from ..engine import store_transaction
from ..sql import names_no_uuid_row
from ..tables.tasks import automation_occurrences, events, tasks
from .reducer import recorded_occurrence_ids
from .state import TaskStoreState

_OCCURRENCE_CREATED = "task.occurrence_created"


def project_automation_occurrences(conn: Connection, automation_id: str) -> None:
    """Project new links while the caller holds the parent Task write lock."""
    projected = automation_occurrences.c
    last = conn.execute(
        select(projected.ordinal, projected.event_sequence)
        .where(projected.automation_id == automation_id)
        .order_by(projected.ordinal.desc())
        .limit(1)
    ).first()
    occurrence_id = events.c.payload["occurrenceId"].as_string()
    first_links = (
        select(occurrence_id.label("occurrence_id"), func.min(events.c.sequence).label("position"))
        .where(
            events.c.task_id == automation_id,
            events.c.type == _OCCURRENCE_CREATED,
            events.c.sequence > (last.event_sequence if last else -1),
            occurrence_id.is_not(None),
            ~select(projected.ordinal).where(
                projected.automation_id == automation_id, projected.occurrence_id == occurrence_id,
            ).exists(),
        )
        .group_by(occurrence_id)
        .subquery()
    )
    conn.execute(insert(automation_occurrences).from_select(
        ["automation_id", "occurrence_id", "ordinal", "event_sequence"],
        select(
            literal(automation_id, type_=projected.automation_id.type),
            first_links.c.occurrence_id,
            (last.ordinal if last else 0) + func.row_number().over(order_by=first_links.c.position),
            first_links.c.position,
        ),
    ))


class TaskOccurrenceNumberReads(TaskStoreState):
    def automation_occurrence_number(self, automation_id: str, occurrence_id: str) -> int | None:
        if names_no_uuid_row(self.engine, automation_id):
            return None
        projected = automation_occurrences.c
        with store_transaction(self.engine) as conn:
            ordinal = conn.scalar(select(projected.ordinal).where(
                projected.automation_id == automation_id,
                projected.occurrence_id == occurrence_id,
            ))
            if ordinal is not None:
                return ordinal

            # A rolling deployment can still append an unprojected link with
            # an older writer. Rank it in SQL until a new writer catches up.
            link = events.c.payload["occurrenceId"].as_string()
            scope = (events.c.task_id == automation_id, events.c.type == _OCCURRENCE_CREATED)
            position = conn.scalar(select(func.min(events.c.sequence)).where(*scope, link == occurrence_id))
            if position is not None:
                return conn.scalar(select(func.count(link.distinct())).where(*scope, events.c.sequence <= position))
            has_events = select(events.c.sequence).where(events.c.task_id == tasks.c.id).exists()
            snapshot = conn.execute(
                select(tasks.c.snapshot["events"], tasks.c.snapshot["occurrenceIds"])
                .where(tasks.c.id == automation_id, ~has_events)
            ).first()
            if snapshot:
                history, legacy_ids = snapshot
                ids = recorded_occurrence_ids(history) if history else legacy_ids or []
                if occurrence_id in ids:
                    return ids.index(occurrence_id) + 1
            return None
