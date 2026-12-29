"""Build the same control-plane checks for embedded and standalone execution."""

from __future__ import annotations

from dataclasses import dataclass
from functools import partial

from ..api.chat.report_worker import ReportWorker
from ..api.deps import AppContext
from ..api.projects.access import project_session_fields
from ..api.tasks.payloads import request_reader
from ..automations.connection_events import ConnectionPoller
from ..automations.service import AutomationService, max_runs_per_hour_from_env
from ..collaboration.thread_queue.dispatcher import ThreadQueueDispatcher
from ..execution.artifact_deletion import ArtifactDeletionWorker
from ..execution.artifact_indexing import ArtifactIndexWorker
from ..execution.lifecycle import ExecutionLifecycleService
from ..notifications.decision_email import DecisionEmailWorker
from ..notifications.watcher import ComputerNotificationWatcher, watch_interval_from_env
from ..projects.issue_sync import IssueSyncWorker
from ..tasks.scheduler import TaskScheduler
from ..workers.periodic import ThreadedWorker
from .stores import Stores


def build_task_scheduler(context: AppContext) -> TaskScheduler:
    """Build a scheduler without starting its loop, for either execution mode."""
    settings = context.settings
    automations = AutomationService(
        task_store=context.task_store,
        session_store=context.session_store,
        automation_store=context.automation_store,
        project_store=context.project_store,
        max_runs_per_hour=max_runs_per_hour_from_env(),
        batch=settings.automation_outbox_batch,
        connections=context.connections,
    )
    scheduler = TaskScheduler(
        automations=automations,
        task_store=context.task_store,
        registry=context.registry,
        backend=context.backend,
        team_store=context.team_store,
        project_store=context.project_store,
        managed_node_store=context.managed_node_store,
        org_settings_store=context.org_settings_store,
        interval_seconds=settings.task_scheduler_interval_seconds,
        max_dispatches_per_tick=settings.task_scheduler_max_dispatches,
        today=context.today,
    )
    scheduler.thread_queue = ThreadQueueDispatcher(context)
    return scheduler


type PeriodicCheck = ThreadedWorker | TaskScheduler | ReportWorker


@dataclass
class BackgroundServices:
    scheduler: TaskScheduler | None
    computer_notifications: ComputerNotificationWatcher
    execution_lifecycle: ExecutionLifecycleService
    issue_sync: IssueSyncWorker
    artifact_indexer: ArtifactIndexWorker | None = None
    artifact_deletion: ArtifactDeletionWorker | None = None
    connection_poller: ConnectionPoller | None = None
    report_worker: ReportWorker | None = None
    decision_email: DecisionEmailWorker | None = None

    def jobs(self) -> dict[str, PeriodicCheck | None]:
        """In embedded startup order. Keep disabled names for stalled-job recovery."""
        return {
            "relay.execution_recovery": self.execution_lifecycle,
            "relay.computer_notifications": self.computer_notifications,
            "relay.decision_email": self.decision_email,
            "relay.artifact_index": self.artifact_indexer,
            "relay.artifact_deletion": self.artifact_deletion,
            "relay.scheduler": self.scheduler,
            "relay.github_issue_sync": self.issue_sync,
            "relay.automation_reports": self.report_worker,
            "relay.connection_polls": self.connection_poller,
        }


def build_workers(
    context: AppContext,
    stores: Stores,
    *,
    decision_email: DecisionEmailWorker | None,
) -> BackgroundServices:
    settings = context.settings
    scheduler = build_task_scheduler(context) if settings.task_scheduler_enabled else None
    if scheduler is None:
        # External mode still has a scheduler. Only disable outbox writes when
        # no process is configured to drain it.
        stores.tasks.emit_automation_events = False
        stores.sessions.emit_automation_events = False

    return BackgroundServices(
        scheduler=scheduler,
        execution_lifecycle=context.execution_lifecycle,
        computer_notifications=ComputerNotificationWatcher(
            context.registry, stores.auth, stores.notifications, interval_seconds=watch_interval_from_env(),
            bundled_client_version=context.registry.bundled_client_version,
        ),
        decision_email=decision_email,
        artifact_indexer=ArtifactIndexWorker(
            stores.sessions,
            interval_seconds=settings.artifact_index_interval_seconds,
            lease_seconds=settings.artifact_index_lease_seconds,
            max_attempts=settings.artifact_index_max_attempts,
        ) if settings.artifact_index_enabled else None,
        artifact_deletion=ArtifactDeletionWorker(
            stores.sessions, retention_days=settings.artifact_delete_retention_days,
        ) if stores.blob is not None else None,
        issue_sync=IssueSyncWorker(context, request_reader(), partial(project_session_fields, context)),
        report_worker=ReportWorker(context) if scheduler is not None else None,
        connection_poller=ConnectionPoller(scheduler.automations) if (
            scheduler and scheduler.automations and context.connections and context.connections.configs
        ) else None,
    )
