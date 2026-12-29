from __future__ import annotations

from collections.abc import Callable
from typing import Any

from sqlalchemy import (
    delete,
    insert,
    select,
    update,
)
from sqlalchemy.exc import IntegrityError

from ...core.ids import new_database_id, now_iso
from ...core.project_predefined_workflows import prune_removed_members, valid_predefined_workflows
from ...core.project_roles import project_with_manager
from ...projects.setup_result import generated_setup_name
from ..db_time import format_db_time, parse_db_time
from ..engine import create_all_tables, shared_engine, store_transaction
from ..listeners import ChangeListener
from ..sql import metadata as shared_metadata
from ..tables import projects as projects_tables
from ..tables.chat import integrations
from ..tables.reports import supervision
from .manager import ManagerRows
from .reads import ProjectReads
from .tool_reads import ProjectToolReads

PROJECT_NAME_MAX_LENGTH = 120


class ProjectValidationError(ValueError):
    def __init__(self, code: str, message: str | None = None):
        self.code = code
        super().__init__(message or code)


class ProjectVersionConflict(RuntimeError):
    pass


class ChannelBindingConflict(ProjectVersionConflict):
    def __init__(self, provider: str):
        super().__init__(f"{provider}_connection_already_bound")


class _ProjectWriteConflict(RuntimeError):
    pass


class DatabaseProjectStore(ManagerRows, ProjectToolReads, ProjectReads):
    """Event-authoritative projects with roster rows as a query projection."""

    metadata = shared_metadata
    events_table = projects_tables.events_table

    def __init__(self, database_url: str, *, create_schema: bool = False):
        self.engine = shared_engine(database_url)
        self.proposal_changes = ChangeListener("Project proposals")
        if create_schema:
            create_all_tables(self.engine)

    def create_project(
        self, owner_user_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        project = project_with_manager(_new_project(owner_user_id, payload))
        event = _project_event(project["id"], "project.created", {"project": project})
        try:
            with store_transaction(self.engine) as conn:
                conn.execute(insert(self.projects).values(**_project_row(project)))
                self._replace_members(conn, project)
                conn.execute(
                    insert(self.events_table).values(
                        **_event_row(project["id"], 0, event)
                    )
                )
                project, = self._with_agent_roles(conn, [project])
        except IntegrityError as error:
            if _is_name_conflict(error):
                raise ProjectValidationError("project_name_taken") from error
            raise
        return project

    def update_project(
        self,
        project_id: str,
        patch: dict[str, Any],
        *,
        expected_version: int,
    ) -> dict[str, Any]:
        normalized = _normalize_project_patch(patch)

        def mutate(current: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
            applied = dict(normalized)
            for provider in ("feishu", "telegram"):
                field = provider + "IntegrationId"
                if field in applied and applied[field] != current.get(field):
                    applied[provider + "BindingRevision"] = current["version"] + 1
            selections = applied.get("predefinedWorkflows", current.get("predefinedWorkflows"))
            if "members" in applied and selections:
                pruned = prune_removed_members(selections, applied["members"])
                if pruned != selections:
                    applied["predefinedWorkflows"] = pruned
            updated = {
                **current,
                **applied,
                "version": int(current["version"]) + 1,
                "updatedAt": now_iso(),
            }
            updated = project_with_manager(updated)
            return updated, {"patch": applied, "project": updated}

        return self._mutate(
            project_id,
            "project.updated",
            expected_version=expected_version,
            mutate=mutate,
        )

    def transfer_channel(
        self, owner: str, provider: str, integration_id: str, target: dict[str, Any] | None,
        *, expected_source: str | None, expected_destination: str | None,
    ) -> None:
        """Apply the confirmed move and both Project events as a single commit."""
        field = provider + "IntegrationId"
        with store_transaction(self.engine) as conn:
            if not conn.scalar(select(integrations.c.integration_id).where(
                integrations.c.integration_id == integration_id,
            ).with_for_update()):
                raise ProjectVersionConflict(integration_id)
            source = conn.scalar(select(self.projects.c.snapshot).where(
                self.projects.c.owner_user_id == owner, self.projects.c.archived_at.is_(None),
                self.projects.c.snapshot[field].as_string() == integration_id,
            ))
            if (source and source["id"]) != expected_source or (target and target.get(field)) != expected_destination:
                raise ProjectVersionConflict(integration_id)
            if source and target and source["id"] == target["id"]:
                return
            if source and target:
                # Opposite moves across two Channels must lock Projects in
                # the same order, even though the source is always cleared first.
                conn.execute(select(self.projects.c.id).where(
                    self.projects.c.id.in_([source["id"], target["id"]]),
                ).order_by(self.projects.c.id).with_for_update()).all()
            if source:
                self.update_project(source["id"], {field: None}, expected_version=source["version"])
            if target:
                self.update_project(target["id"], {field: integration_id}, expected_version=target["version"])

    def record_setup(self, project_id: str, setup: dict[str, Any]) -> dict[str, Any]:
        """Record an agent-drafted setup's progress on the project."""
        return self.mutate_setup(project_id, lambda _latest: setup)

    def mutate_setup(
        self,
        project_id: str,
        change: Callable[[dict[str, Any]], dict[str, Any] | None],
    ) -> dict[str, Any]:
        """Transition a setup against the locked project; None means no change.

        Re-evaluate on a version conflict, so results cannot overwrite an
        owner's resolution or a newer draft between reading and recording.
        """

        include_name = True

        def fields(latest: dict[str, Any]) -> dict[str, Any] | None:
            setup = change(latest)
            if setup is None:
                return None
            name = generated_setup_name(latest, setup) if include_name else None
            return {"setup": setup, **(_normalize_project_patch({"name": name}) if name else {})}

        try:
            return self._mutate_current(project_id, "project.setup_recorded", fields)
        except ProjectValidationError as error:
            if error.code != "project_name_taken":
                raise
            # A naming collision must not lose the proposal. The owner can
            # choose another name when applying it; no suffix is invented.
            include_name = False
            return self._mutate_current(project_id, "project.setup_recorded", fields)

    def add_context_suggestions(
        self,
        project_id: str,
        merge: Callable[[dict[str, Any]], list[dict[str, Any]]],
    ) -> dict[str, Any]:
        """Record context lines a run proposed; `merge` folds them into the
        latest pending list so concurrent runs never drop each other's."""
        return self._mutate_current(
            project_id,
            "project.context_suggested",
            lambda latest: {"contextSuggestions": merge(latest)},
        )

    def _mutate_current(
        self,
        project_id: str,
        event_type: str,
        change: Callable[[dict[str, Any]], dict[str, Any] | None],
    ) -> dict[str, Any]:
        """Apply an execution-plane change against whatever revision is current.

        Run results do not come from an editor holding a revision. The change
        still bumps the version, so an editor's stale save surfaces as the
        usual conflict instead of erasing what the run recorded.
        """
        for _ in range(3):
            current = self.get_project(project_id)
            if current is None:
                raise KeyError(project_id)

            def mutate(
                latest: dict[str, Any],
            ) -> tuple[dict[str, Any], dict[str, Any]] | None:
                fields = change(latest)
                if fields is None:
                    return None
                updated = {
                    **latest,
                    **fields,
                    "version": int(latest["version"]) + 1,
                    "updatedAt": now_iso(),
                }
                return updated, {**fields, "project": updated}

            try:
                return self._mutate(
                    project_id,
                    event_type,
                    expected_version=int(current["version"]),
                    mutate=mutate,
                )
            except ProjectVersionConflict:
                if current.get("archivedAt"):
                    raise
        raise ProjectVersionConflict(project_id)

    def archive_project(
        self, project_id: str, *, expected_version: int
    ) -> dict[str, Any]:
        def mutate(current: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
            timestamp = now_iso()
            archived = {
                **current,
                "enabled": False,
                "archivedAt": timestamp,
                "updatedAt": timestamp,
                "version": int(current["version"]) + 1,
            }
            return archived, {"project": archived}

        return self._mutate(
            project_id,
            "project.archived",
            expected_version=expected_version,
            mutate=mutate,
        )

    def unarchive_project(
        self, project_id: str, *, expected_version: int
    ) -> dict[str, Any]:
        """Reopen an archived project as it stood, enabled again.

        Nothing about its roster or computer is re-checked here: dispatch
        admits work against the current agents and nodes as it always does.
        A live project with the same name refuses it (`project_name_taken`).
        """

        def mutate(
            current: dict[str, Any],
        ) -> tuple[dict[str, Any], dict[str, Any]] | None:
            if not current.get("archivedAt"):
                return None
            restored = {
                key: value for key, value in current.items() if key != "archivedAt"
            }
            restored = {
                **restored,
                "enabled": True,
                "updatedAt": now_iso(),
                "version": int(current["version"]) + 1,
            }
            # An archived Project releases its Channels. Never take one back
            # from a Project that claimed it in the meantime.
            with store_transaction(self.engine) as conn:
                for provider in ("feishu", "telegram"):
                    field = provider + "IntegrationId"
                    if restored.get(field) and conn.scalar(select(self.projects.c.id).where(
                        self.projects.c.archived_at.is_(None),
                        self.projects.c.snapshot[field].as_string() == restored[field],
                    )):
                        restored[field] = None
                        restored[provider + "BindingRevision"] = restored["version"]
            return restored, {"project": restored}

        return self._mutate(
            project_id,
            "project.unarchived",
            expected_version=expected_version,
            mutate=mutate,
            allow_archived=True,
        )

    def events(self, project_id: str) -> list[dict[str, Any]]:
        with store_transaction(self.engine) as conn:
            rows = (
                conn.execute(
                    select(
                        self.events_table.c.id,
                        self.events_table.c.type,
                        self.events_table.c.timestamp,
                        self.events_table.c.payload,
                    )
                    .where(self.events_table.c.project_id == project_id)
                    .order_by(self.events_table.c.sequence)
                )
                .mappings()
                .all()
            )
        if not rows and not self.get_project(project_id):
            raise KeyError(project_id)
        return [
            {
                "id": str(row["id"]),
                "type": row["type"],
                "projectId": project_id,
                "timestamp": format_db_time(row["timestamp"]),
                **row["payload"],
            }
            for row in rows
        ]

    def _mutate(
        self,
        project_id: str,
        event_type: str,
        *,
        expected_version: int,
        mutate: Callable[[dict[str, Any]], tuple[dict[str, Any], dict[str, Any]] | None],
        allow_archived: bool = False,
    ) -> dict[str, Any]:
        for attempt in range(3):
            try:
                with store_transaction(self.engine) as conn:
                    row = (
                        conn.execute(
                            select(
                                self.projects.c.id,
                                self.projects.c.snapshot,
                                self.projects.c.event_version,
                            )
                            .where(self.projects.c.id == project_id)
                            .with_for_update()
                        )
                        .mappings()
                        .first()
                    )
                    if not row:
                        raise KeyError(project_id)
                    if row["snapshot"].get("archivedAt") and not allow_archived:
                        raise ProjectVersionConflict(project_id)
                    current = project_with_manager(dict(row["snapshot"]))
                    if int(current["version"]) != expected_version:
                        raise ProjectVersionConflict(project_id)
                    result = mutate(current)
                    if result is None:
                        project, = self._with_agent_roles(conn, [current])
                        return project
                    project, payload = result
                    sequence = int(row["event_version"])
                    claimed = conn.execute(
                        update(self.projects)
                        .where(
                            self.projects.c.id == row["id"],
                            self.projects.c.event_version == sequence,
                        )
                        .values(**_project_row(project, database_id=row["id"]))
                    )
                    if claimed.rowcount != 1:
                        raise _ProjectWriteConflict(project_id)
                    if current.get("botAgentId") != project.get("botAgentId") or project.get("archivedAt"):
                        conn.execute(delete(supervision).where(supervision.c.project == project_id))
                    self._replace_members(conn, project)
                    event = _project_event(project_id, event_type, payload)
                    conn.execute(
                        insert(self.events_table).values(
                            **_event_row(row["id"], sequence, event)
                        )
                    )
                    project, = self._with_agent_roles(conn, [project])
                return project
            except _ProjectWriteConflict:
                if attempt == 2:
                    raise
            except IntegrityError as error:
                for provider in ("feishu", "telegram"):
                    if f"uq_projects_live_{provider}_channel" in str(error):
                        raise ChannelBindingConflict(provider) from error
                if _is_name_conflict(error):
                    raise ProjectValidationError("project_name_taken") from error
                raise
        raise _ProjectWriteConflict(project_id)

    def _replace_members(self, conn: Any, project: dict[str, Any]) -> None:
        conn.execute(
            delete(self.members).where(self.members.c.project_id == project["id"])
        )
        rows = [
            {
                "id": new_database_id(),
                "project_id": project["id"],
                "agent_id": member["agentId"],
                "role": member["role"],
                "responsibilities": member["responsibilities"],
                "instructions": member.get("instructions"),
                "enabled": member.get("enabled", True),
                "position": position,
            }
            for position, member in enumerate(project["members"])
        ]
        if rows:
            conn.execute(insert(self.members), rows)


def _new_project(owner_user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    project_id = new_database_id()
    timestamp = now_iso()
    return {
        "id": project_id,
        "ownerUserId": owner_user_id,
        "name": _required_text(
            payload.get("name"),
            "project_name_required",
            max_length=PROJECT_NAME_MAX_LENGTH,
        ),
        "description": payload.get("description") or "",
        "goal": payload.get("goal") or "",
        "context": payload.get("context") or "",
        "contextRevision": 1 if payload.get("context") else 0,
        "computerId": _required_text(
            payload.get("computerId"), "project_computer_required"
        ),
        "workspaceLayout": "project",
        "workspaceSubpath": payload.get("workspaceSubpath") or f"projects/{project_id}",
        **(
            {"workspaceHostPath": payload["workspaceHostPath"]}
            if payload.get("workspaceHostPath")
            else {}
        ),
        "botAgentId": payload.get("botAgentId"),
        "managerThreadId": None,
        "members": list(payload["members"]),
        "enabled": payload.get("enabled") is not False,
        "version": 1,
        "createdAt": timestamp,
        "updatedAt": timestamp,
    }


def _normalize_project_patch(patch: dict[str, Any]) -> dict[str, Any]:
    allowed = {
        "name",
        "description",
        "goal",
        "context",
        "contextRevision",
        "setup",
        "contextSuggestions",
        "botAgentId",
        "botName",
        "botAgent",
        "automationReportsEnabled", "taskUpdatesEnabled", "taskRecoveryMode",
        "feishuIntegrationId",
        "telegramIntegrationId",
        "members",
        "predefinedWorkflows",
        "enabled",
    }
    unknown = set(patch) - allowed
    if unknown:
        raise ProjectValidationError("project_patch_unsupported")
    normalized = dict(patch)
    if "name" in normalized:
        normalized["name"] = _required_text(
            normalized["name"],
            "project_name_required",
            max_length=PROJECT_NAME_MAX_LENGTH,
        )
    if "enabled" in normalized and not isinstance(normalized["enabled"], bool):
        raise ProjectValidationError("project_enabled_invalid")
    for key in ("description", "goal", "context"):
        if key in normalized and not isinstance(normalized[key], str):
            raise ProjectValidationError(f"project_{key}_invalid")
    if "predefinedWorkflows" in normalized and not valid_predefined_workflows(normalized["predefinedWorkflows"]):
        raise ProjectValidationError("project_workflow_change_invalid")
    if "setup" in normalized and not isinstance(normalized["setup"], dict):
        raise ProjectValidationError("project_setup_invalid")
    if "contextRevision" in normalized and (
        not isinstance(normalized["contextRevision"], int)
        or isinstance(normalized["contextRevision"], bool)
    ):
        raise ProjectValidationError("project_context_revision_invalid")
    return normalized


def _required_text(value: Any, code: str, *, max_length: int | None = None) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ProjectValidationError(code)
    normalized = value.strip()
    if max_length is not None and len(normalized) > max_length:
        raise ProjectValidationError("project_name_too_long")
    return normalized


def _project_row(
    project: dict[str, Any], *, database_id: str | None = None
) -> dict[str, Any]:
    return {
        "id": database_id or project["id"],
        "owner_user_id": project["ownerUserId"],
        "name": project["name"],
        "name_key": project["name"].casefold(),
        "computer_id": project["computerId"],
        "workspace_subpath": project["workspaceSubpath"],
        "lead_agent_id": project.get("botAgentId"),  # Legacy downgrade projection.
        "enabled": project.get("enabled", True),
        "snapshot": project,
        "event_version": project["version"],
        "created_at": parse_db_time(project["createdAt"]),
        "updated_at": parse_db_time(project["updatedAt"]),
        "archived_at": parse_db_time(project.get("archivedAt")),
    }


def _project_event(
    project_id: str, event_type: str, payload: dict[str, Any]
) -> dict[str, Any]:
    return {
        "id": new_database_id(),
        "type": event_type,
        "projectId": project_id,
        "timestamp": now_iso(),
        **payload,
    }


def _event_row(
    project_database_id: str, sequence: int, event: dict[str, Any]
) -> dict[str, Any]:
    return {
        "id": event["id"],
        "project_id": project_database_id,
        "sequence": sequence,
        "type": event["type"],
        "timestamp": parse_db_time(event["timestamp"]),
        "payload": {
            key: value
            for key, value in event.items()
            if key not in {"id", "type", "projectId", "timestamp"}
        },
    }


def _is_name_conflict(error: IntegrityError) -> bool:
    message = str(error).lower()
    return "uq_projects_live_owner_name" in message or "projects.name_key" in message
