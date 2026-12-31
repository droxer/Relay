"""Session storage contract."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from contextlib import AbstractContextManager
from datetime import UTC, date, datetime, tzinfo
from typing import Any, Protocol

from ...core.workspace_artifacts import ArtifactIndexStatus
from ..workspace import ThreadListFilter, ThreadSummaryPosition


class SessionStore(Protocol):
    def session_event(self, thread_id: str, event_id: str, event_type: str) -> dict[str, Any] | None: ...
    def queue_receipt(self, thread_id: str, message_id: str) -> dict[str, Any] | None: ...
    def queued_thread_ids(self, limit: int = 100, after: str | None = None) -> list[str]: ...
    def create_attachment(self, owner: str, content: bytes, media_type: str) -> dict[str, Any]: ...
    def attachment(self, attachment_id: str) -> dict[str, Any] | None: ...
    def resolve_attachments(self, ids: tuple[str, ...], owner: str, session_id: str | None) -> list[dict[str, Any]]: ...
    def bind_attachments(self, ids: list[str], session_id: str, owner: str) -> None: ...
    def attachment_digest(self, attachment_id: str) -> str | None: ...
    def read_attachment(self, attachment_id: str) -> tuple[dict[str, Any], bytes] | None: ...
    def create_session(self, payload: dict[str, Any]) -> dict[str, Any]: ...
    def append_event(
        self,
        session_id: str,
        event: dict[str, Any],
        *,
        hydrate_events: bool = True,
    ) -> dict[str, Any]: ...
    def get_session(self, session_id: str) -> dict[str, Any]: ...
    def get_session_with_events(
        self,
        session_id: str,
        event_types: tuple[str, ...],
        *,
        include_event_boundary: bool = False,
    ) -> dict[str, Any]: ...
    def get_session_for_dispatch(self, session_id: str) -> dict[str, Any]: ...
    def discussion_messages(self, session_id: str, round_id: str) -> list[dict[str, Any]]: ...
    def discussion_topics(self, thread_id: str, message_ids: set[str]) -> dict[str, str]: ...
    def get_session_for_handoff(self, session_id: str) -> dict[str, Any]: ...
    def scan_session_history(
        self,
        session_id: str,
        *,
        before: int,
        emit: Callable[[dict[str, Any] | str], int],
    ) -> tuple[int, dict[str, Any]]: ...
    def mutation_scope(self, session_id: str) -> AbstractContextManager[Any]: ...
    def record_runtime_affinity(self, session_id: str, computer_id: str) -> dict[str, Any]: ...
    def has_agent_run(self, logical_agent_id: str, placement_ids: set[str]) -> bool: ...
    def session_has_agent_run(self, session_id: str, run_id: str) -> bool: ...
    def pending_permissions(self, session_id: str) -> list[dict[str, Any]]: ...
    def get_thread_access(self, session_id: str, *, include_queue: bool = False) -> dict[str, Any]: ...
    def get_thread_permissions(self, session_id: str) -> dict[str, Any]: ...
    def get_thread_task_context(self, session_id: str) -> dict[str, Any]: ...
    def get_session_header(self, session_id: str) -> dict[str, Any]: ...
    def get_session_for_finalization(self, session_id: str, run_id: str) -> tuple[dict[str, Any], bool]: ...
    def project_thread_id(self, thread_id: str, project_id: str, owner_user_id: str) -> str | None: ...
    def list_session_workflows(self, session_ids: list[str], owner_user_id: str) -> list[dict[str, Any]]: ...
    def session_version(self, session_id: str) -> int: ...
    def session_status(self, session_id: str) -> str: ...
    def get_session_recovery_status(self, session_id: str) -> dict[str, Any]: ...
    def get_session_workspace(self, session_id: str) -> dict[str, Any]: ...
    def summary_read_scope(self) -> AbstractContextManager[None]: ...
    def summary_page_stamp(
        self,
        *,
        owner_user_id: str,
        limit: int,
        before: ThreadSummaryPosition | None,
        project_id: str | None = None,
        thread_filter: ThreadListFilter | None = None,
    ) -> tuple[list[str], list[Any], set[str]] | None: ...
    def run_output_sequences(self, session_id: str, run_id: str) -> dict[str, int]: ...
    def run_output_tail(self, session_id: str, run_id: str, *, max_chars: int) -> str: ...
    def review_output_tail(self, session_id: str, run_id: str, *, max_chars: int, start: int = 0) -> str: ...
    def read_event_page(
        self,
        session_id: str,
        *,
        after_event_id: str | None = None,
        after_sequence: int | None = None,
        limit: int = 256,
        max_bytes: int | None = None,
    ) -> dict[str, Any]: ...
    def read_transcript_page(
        self,
        session_id: str,
        *,
        before: int,
        limit: int,
        max_bytes: int,
    ) -> tuple[int, list[dict[str, Any]]]: ...
    def delete_session(self, session_id: str, *, deleted_by: str | None = None) -> None: ...
    def delete_session_with_task_unlinks(
        self,
        session_id: str,
        task_store: Any,
        *,
        deleted_by: str | None = None,
        preserve_if_linked: bool = False,
    ) -> bool | None: ...
    def list_pending_deletion_ids(
        self,
        *,
        limit: int = 100,
        after: tuple[datetime, str] | None = None,
    ) -> list[tuple[datetime, str]]: ...
    def list_sessions(
        self, *, owner_user_id: str | None = None, include_archived: bool = True
    ) -> list[dict[str, Any]]: ...
    def list_session_record_page(
        self,
        *,
        owner_user_id: str,
        limit: int,
        before: tuple[datetime, str] | None = None,
        include_archived: bool = True,
        project_id: str | None = None,
        thread_filter: ThreadListFilter | None = None,
    ) -> tuple[list[dict[str, Any]], tuple[datetime, str] | None]: ...
    def list_open_sessions_idle_since(self, cutoff: datetime) -> list[dict[str, Any]]: ...
    def list_session_summaries(self, *, owner_user_id: str | None = None, limit: int = 100) -> list[dict[str, Any]]: ...
    def matching_thread_goals(self, owner: str, ids: tuple[str, ...], query: str) -> list[str]: ...
    def list_session_summary_page(
        self,
        *,
        owner_user_id: str | None = None,
        limit: int = 100,
        before: ThreadSummaryPosition | None = None,
        project_id: str | None = None,
        team_id: str | None = None,
        agent_id: str | None = None,
        thread_filter: ThreadListFilter | None = None,
    ) -> tuple[list[dict[str, Any]], ThreadSummaryPosition | None]: ...
    def list_session_snapshots(self, *, owner_user_id: str, project_id: str | None = None) -> list[dict[str, Any]]: ...
    def list_workspace_threads(
        self,
        *,
        owner_user_id: str,
        project_id: str | None = None,
        team_id: str | None = None,
        agent_id: str | None = None,
        limit: int | None = None,
        before: tuple[datetime, str] | None = None,
        preview: bool = False,
    ) -> tuple[list[dict[str, Any]], tuple[datetime, str] | None]: ...
    def workspace_thread_counts(
        self,
        owner: str,
        *,
        project_id: str | None = None,
        team_id: str | None = None,
        agent_id: str | None = None,
    ) -> tuple[int, int]: ...
    def project_thread_count(self, owner: str, project_id: str) -> int: ...
    def thread_message_page(
        self,
        session_id: str,
        *,
        include_goal: bool,
        offset: int | None,
        limit: int,
        max_chars: int,
    ) -> tuple[list[dict[str, Any]], int, int]: ...
    def create_artifact(
        self,
        session_id: str,
        payload: dict[str, Any],
        *,
        hydrate_events: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]: ...
    def write_artifact(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]: ...
    def index_workspace_artifact(
        self,
        session_id: str,
        artifact: dict[str, Any],
        content: bytes | None,
        *,
        hydrate_events: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]: ...
    def index_workspace_artifacts(
        self,
        session_id: str,
        artifacts: Iterable[tuple[dict[str, Any], bytes | None]],
    ) -> int: ...
    def enqueue_workspace_artifacts(
        self,
        session_id: str,
        run_id: str,
        agent_id: str | None,
        items: list[dict[str, Any]],
    ) -> int: ...
    def claim_artifact_index_batches(self, *, limit: int = 1, lease_seconds: float = 300.0) -> list[dict[str, Any]]: ...
    def complete_artifact_index_batch(self, batch_id: str, *, lease_token: str) -> bool: ...
    def requeue_artifact_index_batch(self, batch_id: str, *, attempts: int, lease_token: str) -> bool: ...
    def fail_artifact_index_batch(self, batch_id: str, error: str, *, attempts: int, lease_token: str) -> bool: ...
    def artifact_index_status(self, session_id: str) -> ArtifactIndexStatus: ...
    def pending_artifact_index_batch_count(self) -> int: ...
    def run_indexed_relative_paths(self, session_id: str, run_id: str, paths: set[str]) -> set[str]: ...
    def purge_due_artifact_snapshots(
        self,
        *,
        retention_days: int,
        now: datetime | None = None,
        limit: int = 10,
    ) -> int: ...
    def read_artifact_content(self, session_id: str, artifact_id: str) -> bytes | None: ...
    def read_artifact(self, session_id: str, artifact_id: str) -> str: ...
    def list_artifact_summaries(
        self,
        *,
        owner_user_id: str | None = None,
        workspace_path: str | None = None,
        limit: int = 200,
        project_id: str | None = None,
        team_id: str | None = None,
        agent_id: str | None = None,
    ) -> list[dict[str, Any]]: ...
    def workspace_artifact_count(
        self,
        owner: str,
        *,
        project_id: str | None = None,
        team_id: str | None = None,
        agent_id: str | None = None,
    ) -> int: ...
    def list_artifact_sources(self, session_ids: set[str], owner_user_id: str | None) -> dict[str, dict[str, Any]]: ...
    def list_token_usage(self) -> list[dict[str, Any]]: ...
    def dashboard_session_metrics(
        self,
        *,
        day_window: int = 14,
        now: datetime | None = None,
        date_range: tuple[date, date] | None = None,
        zone: tzinfo = UTC,
        all_time: bool = False,
    ) -> dict[str, Any]: ...
    def dashboard_token_metrics(
        self,
        *,
        zone: tzinfo,
        day_window: int = 14,
        summary_days: int = 7,
        now: datetime | None = None,
        date_range: tuple[date, date] | None = None,
        all_time: bool = False,
        runtime_filter: str | None = None,
        owner_user_id: str | None = None,
    ) -> dict[str, Any]: ...
    def dashboard_conversation_metrics(
        self,
        *,
        date_range: tuple[date, date] | None = None,
        zone: tzinfo = UTC,
        all_time: bool = False,
        owner_user_id: str | None = None,
    ) -> dict[str, int]: ...
