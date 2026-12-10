"""Thread artifacts: records, content snapshots in the blob store, and the workspace-file index.

A mixin of ``DatabaseSessionStore``; it shares the store's engine and tables
(declared on ``SessionStoreState``) and is not used on its own.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Iterable
from itertools import batched
from typing import Any
from loguru import logger
from sqlalchemy import (
    Text,
    func,
    insert,
    literal,
    literal_column,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from .artifact_blobs import artifact_blob_key, blob_metadata, read_blob_snapshot
from .artifact_deletions import enqueue_artifact_deletion
from ..db_time import format_db_time, parse_db_time
from .reducer import append_artifacts
from ...core.ids import new_database_id, now_iso
from ..events import relay_event
from ..engine import publish_database_notification, store_transaction
from ..tables.tasks import task_sessions, tasks
from ..workspace import workspace_thread_scope
from .rows import (
    _canonical_database_session_id,
    artifact_snapshot_extension,
    compact_session_snapshot,
    database_artifact_uri,
    session_artifact_to_row,
    session_event_to_row,
    session_to_row,
    workspace_file_row,
)
from .state import SessionStoreState


class SessionArtifactRows(SessionStoreState):
    def list_artifact_sources(
        self, session_ids: set[str], owner_user_id: str | None,
    ) -> dict[str, dict[str, Any]]:
        """Read artifact metadata and the run identities needed for Task attribution."""
        canonical_ids = {}
        for key in session_ids:
            try:
                canonical_ids[key] = _canonical_database_session_id(key)
            except KeyError:
                continue
        if not canonical_ids:
            return {}
        sessions = self.sessions.c
        snapshot = sessions.snapshot
        fields = ("title", "taskGoal", "ownerUserId", "workspacePath", "updatedAt")
        related_task_ids = select(task_sessions.c.task_id).join(
            tasks, tasks.c.id == task_sessions.c.task_id,
        ).where(
            task_sessions.c.session_id == sessions.id, tasks.c.owner_user_id == owner_user_id,
            tasks.c.is_routine.is_(False),
        ).order_by(task_sessions.c.task_id)
        statement = select(
            sessions.id, *(snapshot[field].as_string().label(field) for field in fields),
            snapshot["artifacts"].label("artifacts"),
            snapshot["agentRuns"].label("agentRuns"),
            snapshot["collaborationRounds"].label("collaborationRounds"),
            snapshot["workflowRuns"].label("workflowRuns"),
            related_task_ids.limit(1).scalar_subquery().label("firstTaskId"),
            related_task_ids.offset(1).limit(1).scalar_subquery().label("secondTaskId"),
        ).where(sessions.owner_user_id == owner_user_id)
        with store_transaction(self.engine) as conn:
            found = {
                row["id"]: {**row, "artifacts": row["artifacts"] or []}
                for batch in batched(sorted(set(canonical_ids.values())), 500, strict=False)
                for row in conn.execute(statement.where(sessions.id.in_(batch))).mappings()
            }
        return {key: found[canonical] for key, canonical in canonical_ids.items() if canonical in found}

    def list_artifact_summaries(
        self, *, owner_user_id: str | None = None,
        workspace_path: str | None = None, limit: int = 200,
        project_id: str | None = None, team_id: str | None = None, agent_id: str | None = None,
    ) -> list[dict[str, Any]]:
        # One indexed range read over the per-file projection: regenerated
        # files are already collapsed to their newest record, and no snapshot,
        # event history, or run log is touched.
        files, sessions = self.workspace_files, self.sessions
        statement = (
            select(
                files.c.artifact,
                files.c.session_id,
                files.c.owner_user_id,
                files.c.workspace_path,
                sessions.c.title,
                sessions.c.task_goal,
                sessions.c.updated_at,
            )
            .select_from(files.join(sessions, sessions.c.id == files.c.session_id))
            .order_by(
                files.c.created_at.desc(),
                files.c.session_id.desc(),
                files.c.artifact_id.desc(),
            )
            .limit(max(1, limit))
        )
        if owner_user_id is not None:
            statement = statement.where(files.c.owner_user_id == owner_user_id)
            if project_id or team_id or agent_id:
                statement = statement.where(*workspace_thread_scope(
                    sessions, owner_user_id, project_id=project_id, team_id=team_id, agent_id=agent_id,
                ))
        if workspace_path is not None:
            statement = statement.where(files.c.workspace_path == workspace_path)
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).mappings().all()
        result = []
        for row in rows:
            artifact = (
                row["artifact"]
                if isinstance(row["artifact"], dict)
                else json.loads(row["artifact"])
            )
            updated = row["updated_at"]
            result.append(
                {
                    **artifact,
                    "sessionId": str(row["session_id"]),
                    "sessionTitle": row["title"],
                    "taskGoal": row["task_goal"],
                    "ownerUserId": str(row["owner_user_id"])
                    if row["owner_user_id"]
                    else None,
                    "workspacePath": row["workspace_path"],
                    "sessionUpdatedAt": format_db_time(
                        parse_db_time(updated) if isinstance(updated, str) else updated
                    ),
                }
            )
        return result

    def workspace_artifact_count(
        self, owner: str, *, project_id: str | None = None,
        team_id: str | None = None, agent_id: str | None = None,
    ) -> int:
        files, sessions = self.workspace_files, self.sessions
        statement = select(func.count()).select_from(files.join(sessions, sessions.c.id == files.c.session_id)).where(
            files.c.owner_user_id == owner,
            *workspace_thread_scope(sessions, owner, project_id=project_id, team_id=team_id, agent_id=agent_id),
        )
        with store_transaction(self.engine) as conn:
            return int(conn.scalar(statement) or 0)

    def _new_artifact_record(
        self, session_id: str, payload: dict[str, Any]
    ) -> tuple[dict[str, Any], str, str]:
        artifact_id = new_database_id()
        extension = payload.get("extension") or "txt"
        body = payload["body"]
        artifact = {
            "id": artifact_id,
            "kind": payload["kind"],
            "title": payload["title"],
            "path": database_artifact_uri(session_id, artifact_id, extension),
            "createdAt": now_iso(),
            **(
                {"agentRunId": payload["agentRunId"]}
                if payload.get("agentRunId")
                else {}
            ),
            "bytes": len(body.encode("utf-8")),
        }
        return artifact, extension, body

    def write_artifact(
        self, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        if not self.get_session(session_id):
            raise KeyError(session_id)
        artifact, extension, body = self._new_artifact_record(session_id, payload)
        with store_transaction(self.engine) as conn:
            session_pk = self._session_pk(conn, session_id)
            conn.execute(
                insert(self.artifacts).values(
                    **session_artifact_to_row(
                        session_pk, artifact, {"extension": extension}, content=body
                    )
                )
            )
        logger.debug(
            "Database artifact written",
            session_id=session_id,
            artifact_id=artifact["id"],
            kind=payload.get("kind"),
            bytes=artifact["bytes"],
        )
        return artifact

    def create_artifact(
        self, session_id: str, payload: dict[str, Any], *, hydrate_events: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        artifact, extension, body = self._new_artifact_record(session_id, payload)
        _, session = self._insert_artifacts_with_events(session_id, [(artifact, {"extension": extension}, body)])
        logger.debug(
            "Database artifact created",
            session_id=session_id,
            artifact_id=artifact["id"],
            kind=payload.get("kind"),
            bytes=artifact["bytes"],
        )
        return artifact, self.get_session(session_id) if hydrate_events else session

    def index_workspace_artifact(
        self, session_id: str, artifact: dict[str, Any], content: bytes | None, *,
        hydrate_events: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Record a generated workspace file with an optional content snapshot.

        The bytes go to the blob store when one is configured, and otherwise
        into the artifacts table base64-encoded; either way the backend can
        serve them without access to the daemon's filesystem.
        """
        prepared = self._prepare_workspace_artifact(session_id, artifact, content)
        _, session = self._write_workspace_artifacts(session_id, [prepared])
        return prepared[0], self.get_session(session_id) if hydrate_events else session

    def index_workspace_artifacts(
        self, session_id: str, artifacts: Iterable[tuple[dict[str, Any], bytes | None]],
    ) -> int:
        """Publish one bounded worker batch after preparing its blobs outside the lock."""
        prepared = [self._prepare_workspace_artifact(session_id, artifact, content)
                    for artifact, content in artifacts]
        if not prepared:
            return 0
        count, _ = self._write_workspace_artifacts(session_id, prepared, include_existing_artifacts=False)
        return count

    def _prepare_workspace_artifact(
        self, session_id: str, artifact: dict[str, Any], content: bytes | None,
    ) -> tuple[dict[str, Any], dict[str, Any], str | None]:
        metadata = {"extension": artifact_snapshot_extension(artifact.get("title"))}
        if content is None:
            return artifact, metadata, None
        artifact = {**artifact, "bytes": len(content)}
        blob_key = self._upload_snapshot(session_id, artifact, content) if self.blob_store is not None else None
        if blob_key is not None:
            metadata.update(blob_metadata(blob_key, content))
            return artifact, metadata, None
        metadata["contentEncoding"] = "base64"
        return artifact, metadata, base64.b64encode(content).decode("ascii")

    def _write_workspace_artifacts(
        self, session_id: str, prepared: list[tuple[dict[str, Any], dict[str, Any], str | None]],
        *, include_existing_artifacts: bool = True,
    ) -> tuple[int, dict[str, Any]]:
        try:
            return self._insert_artifacts_with_events(
                session_id, prepared, include_existing_artifacts=include_existing_artifacts,
            )
        except KeyError:
            keys = [key for _, metadata, _ in prepared if (key := metadata.get("blobKey"))]
            if keys:
                with store_transaction(self.engine) as conn:
                    deleted_at = conn.scalar(select(self.tombstones.c.deleted_at).where(
                        self.tombstones.c.session_id == session_id,
                    ))
                    if deleted_at is not None:
                        enqueue_artifact_deletion(conn, session_id, deleted_at)
                if deleted_at is None:
                    for key in keys:
                        self._discard_blob(key)
            raise

    def _insert_artifacts_with_events(
        self, session_id: str, prepared: list[tuple[dict[str, Any], dict[str, Any], str | None]],
        *, include_existing_artifacts: bool = True,
    ) -> tuple[int, dict[str, Any]]:
        with store_transaction(self.engine) as conn:
            snapshot = self.sessions.c.snapshot
            append_in_database = not include_existing_artifacts and conn.dialect.name == "postgresql"
            read_snapshot = snapshot
            if append_in_database:
                read_snapshot = snapshot.op("-")(literal("artifacts", type_=Text)).label("snapshot")
            row = conn.execute(select(
                self.sessions.c.id, read_snapshot, self.sessions.c.version,
            ).where(self.sessions.c.id == session_id).with_for_update()).mappings().first()
            if not row:
                raise KeyError(session_id)
            session_pk = row["id"]
            sequence = int(row["version"] or 0)
            # Stable IDs let competing claims reuse the same blob key and append
            # an event only for each artifact whose row this transaction inserted.
            unique: dict[str, tuple[dict[str, Any], dict[str, Any], str | None]] = {}
            for artifact, metadata, content in prepared:
                unique.setdefault(artifact["id"], (artifact, metadata, content))
            dialect_insert = postgresql_insert if conn.dialect.name == "postgresql" else sqlite_insert
            inserted = set(conn.scalars(
                dialect_insert(self.artifacts).values([
                    session_artifact_to_row(session_pk, artifact, metadata, content=content)
                    for artifact, metadata, content in unique.values()
                ]).on_conflict_do_nothing(index_elements=[self.artifacts.c.id]).returning(self.artifacts.c.id)
            ))
            artifacts = [artifact for key, (artifact, _, _) in unique.items() if key in inserted]
            version = sequence + len(artifacts)
            session = compact_session_snapshot(row["snapshot"] or {}, event_count=version)
            if not artifacts:
                return 0, session
            events = [relay_event("artifact.created", session_id, {"artifact": artifact}) for artifact in artifacts]
            conn.execute(insert(self.events), [
                session_event_to_row(session_pk, sequence + offset, event)
                for offset, event in enumerate(events)
            ])
            if append_in_database:
                session["artifacts"] = []
            append_artifacts(session, artifacts)
            session["updatedAt"] = events[-1]["timestamp"]
            values = session_to_row(session, version=version, database_id=session_pk)
            if append_in_database:
                # The row is locked. Retain the original array in order while
                # writing only the reduced snapshot fields and the new items.
                projected_snapshot = values["snapshot"]
                new_artifacts = projected_snapshot.pop("artifacts")
                previous_artifacts = func.coalesce(snapshot["artifacts"], literal([], type_=snapshot.type))
                values["snapshot"] = func.jsonb_set(
                    literal(projected_snapshot, type_=snapshot.type),
                    literal_column("'{artifacts}'"),
                    previous_artifacts.op("||")(literal(new_artifacts, type_=snapshot.type)),
                )
            conn.execute(update(self.sessions).where(self.sessions.c.id == session_pk).values(**values))
            self._index_workspace_files(conn, session_pk, session, artifacts)
            publish_database_notification(conn, self.engine, self._event_changes.database_channel, f"session:{session_id}")
            self._notify_event(session_id)
        return len(artifacts), session

    def _upload_snapshot(
        self, session_id: str, artifact: dict[str, Any], content: bytes
    ) -> str | None:
        """Upload a snapshot before its row exists; None keeps it inline.

        Uploading first ensures the row references bytes that already exist.
        If a bucket is unavailable, store the snapshot inline so the
        indexing worker can still finish publishing the artifact.
        """
        assert self.blob_store is not None
        key = artifact_blob_key(session_id, artifact["id"])
        try:
            self.blob_store.put(key, content, content_type=artifact.get("contentType"))
        except Exception as error:  # noqa: BLE001 - botocore's ClientError, without importing it
            logger.error(
                "Blob store upload failed; keeping the artifact snapshot in the database",
                session_id=session_id,
                artifact_id=artifact["id"],
                blob_key=key,
                error=str(error),
            )
            return None
        return key

    def _discard_blob(self, key: str) -> None:
        assert self.blob_store is not None
        try:
            self.blob_store.delete(key)
        except Exception as error:  # noqa: BLE001 - the original failure matters more
            logger.warning("Could not remove an unindexed snapshot blob", blob_key=key, error=str(error))

    def read_artifact_content(self, session_id: str, artifact_id: str) -> bytes | None:
        """Return the stored snapshot bytes for an artifact, if one was kept."""
        with store_transaction(self.engine) as conn:
            session_pk = self._session_pk(conn, session_id)
            row = (
                conn.execute(
                    select(self.artifacts.c.content, self.artifacts.c.metadata)
                    .where(self.artifacts.c.session_id == session_pk)
                    .where(self.artifacts.c.id == artifact_id)
                )
                .mappings()
                .first()
            )
        if row and (row["metadata"] or {}).get("blobKey"):
            return read_blob_snapshot(self.blob_store, row["metadata"])
        if not row or row["content"] is None:
            return None
        if (row["metadata"] or {}).get("contentEncoding") == "base64":
            try:
                return base64.b64decode(row["content"], validate=True)
            except (ValueError, TypeError):
                return None
        return str(row["content"]).encode("utf-8")

    def read_artifact(self, session_id: str, artifact_id: str) -> str:
        with store_transaction(self.engine) as conn:
            session_pk = self._session_pk(conn, session_id)
            row = (
                conn.execute(
                    select(self.artifacts.c.content)
                    .where(self.artifacts.c.session_id == session_pk)
                    .where(self.artifacts.c.id == artifact_id)
                )
                .mappings()
                .first()
            )
        if row and row["content"] is not None:
            return row["content"]
        raise KeyError(f"Unknown artifact {artifact_id} in session {session_id}.")

    def _index_workspace_files(
        self,
        conn: Any,
        session_pk: str,
        session: dict[str, Any],
        artifacts: list[dict[str, Any]],
    ) -> None:
        """Keep session_workspace_files at the newest artifact per file.

        Artifacts are visited in log order, so on a createdAt tie the later
        one wins -- the same rank ``helpers.workspace_artifacts`` uses.
        """
        dialect_insert = (
            postgresql_insert if conn.dialect.name == "postgresql" else sqlite_insert
        )
        files = self.workspace_files
        newest: dict[str, dict[str, Any]] = {}
        for artifact in artifacts:
            row = workspace_file_row(session_pk, session, artifact)
            if row is None:
                continue
            key = row["file_key"]
            previous = newest.get(key)
            if previous is None or row["created_at"] >= previous["created_at"]:
                newest[key] = row
        for rows in batched(newest.values(), 200, strict=False):
            statement = dialect_insert(files).values(list(rows))
            conn.execute(statement.on_conflict_do_update(
                index_elements=[files.c.session_id, files.c.file_key],
                set_={key: statement.excluded[key] for key in ("artifact_id", "created_at", "artifact")},
                where=statement.excluded.created_at >= files.c.created_at,
            ))
