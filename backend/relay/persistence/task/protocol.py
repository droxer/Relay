"""Task storage contract."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, date, datetime, tzinfo
from typing import Any, Protocol

from ...core.automation_listing import AutomationListRequest
from ...core.issue_listing import IssueListRequest
from ...core.models import AgentName
from ...core.task_attachments import TaskAttachment


@dataclass(frozen=True)
class TaskDispatchAssignment:
    """Assignment and execution revision fenced between routing and dispatch claim."""

    agent_id: str | None
    team_id: str | None
    project_id: str | None
    user_id: str | None
    execution_revision: int = 0
    workflow_id: str | None = None
    reviewed_version: int | None = None
    ai_acceptance: bool = False

    @classmethod
    def capture(cls, task: dict[str, Any]) -> TaskDispatchAssignment:
        return cls(
            workflow_id=task.get("assignedWorkflowId"),
            ai_acceptance=task.get("acceptancePolicy") == "ai",
            reviewed_version=task.get("reviewedWorkflowVersion"),
            agent_id=task.get("assignedAgentId"),
            team_id=task.get("assignedTeamId"),
            project_id=task.get("projectId"),
            user_id=task.get("assigneeUserId") or task.get("ownerUserId"),
            execution_revision=(task.get("executionOwner") or {}).get("revision", 0),
        )

    def matches(self, task: dict[str, Any]) -> bool:
        return self == self.capture(task)


class TaskStore(Protocol):
    @property
    def engine(self) -> Any: ...
    def count_wip(self, scope: str) -> int: ...
    def wip_limit_for_user(self, scope: str) -> int: ...
    def task_write_scope(self, task_id: str) -> AbstractContextManager[dict[str, Any]]: ...
    def create_task(self, payload: dict[str, Any]) -> dict[str, Any]: ...
    def stage_task_attachment(self, owner: str, filename: str, content: bytes, content_type: str) -> TaskAttachment: ...
    def set_task_attachments(self, task_id: str, owner: str, ids: tuple[str, ...]) -> dict[str, Any]: ...
    def task_attachment_digest(self, task_id: str, attachment_id: str) -> str | None: ...
    def read_task_attachment(self, task_id: str, attachment_id: str) -> tuple[TaskAttachment, bytes] | None: ...
    def get_task(self, task_id: str) -> dict[str, Any]: ...
    def get_task_record(self, task_id: str, *, for_update: bool = False) -> dict[str, Any]: ...
    def automation_occurrence_number(self, automation_id: str, occurrence_id: str) -> int | None: ...
    def active_automation_occurrence_id(self, automation_id: str, owner: str | None) -> str | None: ...
    def automation_file_records(self, automation_id: str, owner: str) -> list[dict[str, Any]]: ...
    def get_task_header(self, task_id: str) -> dict[str, Any]: ...
    def issue_page(self, request: IssueListRequest) -> tuple[list[dict[str, Any]], dict[str, Any]]: ...
    def automation_page(self, request: AutomationListRequest) -> tuple[list[dict[str, Any]], dict[str, Any]]: ...
    def automation_record_context(self, owner: str, task: dict[str, Any]) -> dict[str, Any]: ...
    def linked_computer(self, owner: str, session_ids: list[str]) -> str | None: ...
    def prerequisite_choices(
        self, owner: str, project_id: str, task_ids: list[str] | None = None
    ) -> list[dict[str, Any]]: ...
    def prerequisite_choice_page(
        self,
        owner: str,
        project_id: str,
        task_id: str,
        query: str,
        requested_page: int,
    ) -> dict[str, Any]: ...
    def task_activity_page(self, task_id: str, *, limit: int, before: int | None) -> dict[str, Any]: ...
    def task_lifecycle_events(self, task_id: str) -> list[dict[str, Any]]: ...
    def record_round(
        self,
        task_id: str,
        *,
        round_result: dict[str, Any] | None = None,
        round_count: int | None = None,
        continuation_session_id: str | None = None,
        clear_continuation: bool = False,
        execution_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...
    def list_tasks(self, *, user_id: str | None = None, limit: int | None = None) -> list[dict[str, Any]]: ...
    def list_task_record_page(
        self,
        owner: str,
        *,
        limit: int,
        before: tuple[datetime, str] | None,
    ) -> tuple[list[dict[str, Any]], tuple[datetime, str] | None]: ...
    def list_tasks_for_session(self, session_id: str) -> list[dict[str, Any]]: ...
    def thread_permission_mode(self, user_id: str, thread_id: str, *, project_id: str | None) -> str: ...
    def thread_tasks(
        self,
        user_id: str,
        thread_id: str,
        *,
        active_task_id: str | None,
        project_id: str | None,
        next_steps: list[str],
    ) -> list[dict[str, Any]]: ...
    def occurrence_positions(
        self,
        automation_id: str,
        owner: str,
        *,
        limit: int,
        before: tuple[str, str, str] | None = None,
    ) -> list[tuple[str, str, str]]: ...
    def task_run_records(
        self,
        owner: str,
        ids: list[str],
        *,
        with_timing: bool = True,
    ) -> list[dict[str, Any]]: ...
    def task_rollup_event_page(
        self,
        owner: str,
        task_id: str,
        *,
        include_occurrences: bool,
        limit: int,
        before: tuple[datetime, str, int] | None,
    ) -> tuple[list[dict[str, Any]], tuple[datetime, str, int] | None]: ...
    def thread_list_task_links(
        self,
        session_ids: list[str],
        user_id: str,
    ) -> tuple[list[dict[str, Any]], set[str]]: ...
    def count_home_tasks_needing_attention(self, user_id: str, snoozed: dict[str, str]) -> int: ...
    def home_tasks(
        self,
        user_id: str,
        today: date,
        snoozed: dict[str, str],
    ) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any] | None, int]: ...
    def project_dashboard(self, user_id: str, project_id: str, today: date) -> dict[str, Any]: ...
    def dashboard_task_metrics(
        self,
        *,
        date_range: tuple[date, date] | None = None,
        zone: tzinfo = UTC,
        all_time: bool = False,
    ) -> dict[str, Any]: ...
    def user_home_task_stats(
        self,
        user_id: str,
        *,
        date_range: tuple[date, date] | None = None,
        zone: tzinfo = UTC,
        all_time: bool = False,
    ) -> dict[str, int]: ...
    def find_tasks_by_external_refs(self, refs: list[str]) -> list[dict[str, Any]]: ...
    def list_task_summaries(
        self,
        *,
        user_id: str | None = None,
        limit: int | None = None,
        task_ids: list[str] | None = None,
        project_id: str | None = None,
        assigned_agent_id: str | None = None,
        assigned_team_id: str | None = None,
        statuses: frozenset[str] | None = None,
        scope: str | None = None,
        computer_id: str | None = None,
        activity_view: bool = False,
    ) -> list[dict[str, Any]]: ...
    def workspace_task_counts(
        self,
        owner: str,
        *,
        statuses: frozenset[str],
        project_id: str | None = None,
        team_id: str | None = None,
        agent_id: str | None = None,
    ) -> tuple[int, int]: ...
    def update_task(
        self,
        task_id: str,
        payload: dict[str, Any],
        *,
        assignment: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...
    def update_task_if_not_dispatching(
        self,
        task_id: str,
        payload: dict[str, Any],
        *,
        assignment: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...
    def delete_task(
        self,
        task_id: str,
        *,
        deleted_by: str | None = None,
        reject_active_claim: bool = False,
        active_linked_session: Callable[[dict[str, Any]], bool] | None = None,
    ) -> dict[str, Any]: ...
    def link_session(self, task_id: str, session_id: str) -> dict[str, Any]: ...
    def unlink_session(self, task_id: str, session_id: str) -> dict[str, Any]: ...
    def set_task_prerequisites(
        self, task_id: str, prerequisite_ids: list[str], *, actor_user_id: str | None = None
    ) -> dict[str, Any]: ...
    def open_prerequisites_for(self, task_ids: list[str]) -> dict[str, list[str]]: ...
    def prerequisite_summaries(self, owner: str, task_ids: list[str]) -> list[dict[str, Any]]: ...
    def tag_usage_rows(self, owner: str, *, lock_ids: list[str] | None = None) -> list[dict[str, Any]]: ...
    def saved_tags(self, owner: str) -> list[dict[str, str]]: ...
    def save_tag(self, owner: str, name: str) -> bool: ...
    def replace_saved_tags(self, owner: str, remove_keys: list[str], name: str | None) -> None: ...
    def rewrite_task_tags(
        self, task_id: str, tags: list[str], *, actor_user_id: str, operation: str
    ) -> dict[str, Any]: ...
    def task_dependents(self, task_id: str) -> list[str]: ...
    def append_event(
        self,
        task_id: str,
        event: dict[str, Any],
        *,
        execution_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...
    def record_activity(
        self,
        task_id: str,
        message: str,
        payload: dict[str, Any] | None = None,
        *,
        execution_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...
    def record_dispatch_outcome(
        self,
        task_id: str,
        state: str,
        *,
        code: str | None = None,
        message: str | None = None,
    ) -> dict[str, Any]: ...
    def record_dispatch_retry(
        self,
        task_id: str,
        *,
        failure_count: int,
        next_attempt_at: str,
        code: str | None = None,
        message: str | None = None,
    ) -> dict[str, Any]: ...
    def clear_dispatch_retry(self, task_id: str) -> dict[str, Any]: ...
    def claim_task_for_dispatch(
        self,
        task_id: str,
        agent: AgentName,
        message: str | None = None,
        *,
        expected_assignment: TaskDispatchAssignment | None = None,
    ) -> dict[str, Any] | None: ...
    def release_dispatch_claim(self, task_id: str, claim_id: str) -> dict[str, Any]: ...
    def assign_task(self, task_id: str, agent: AgentName, agent_id: str | None = None) -> dict[str, Any]: ...
    def set_task_assignment(self, task_id: str, agent: AgentName, agent_id: str) -> dict[str, Any]: ...
    def set_task_team_assignment(self, task_id: str, team_id: str) -> dict[str, Any]: ...
    def unassign_task(self, task_id: str) -> dict[str, Any]: ...
    def create_triggered_occurrence(
        self,
        routine_id: str,
        *,
        run_date: str,
        trigger_kind: str,
        depth: int,
        context: str,
        summary: dict[str, Any] | None = None,
        allow_paused: bool = False,
    ) -> dict[str, Any] | None: ...
    def list_trigger_automations(self) -> list[dict[str, Any]]: ...
