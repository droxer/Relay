"""Shared control plane for HTTP processes and the standalone worker."""

from __future__ import annotations

import os
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Literal

from loguru import logger

from ..accounts.github_connection import GitHubConnectionService
from ..accounts.password_reset import PasswordResetService, password_reset_config_from_env
from ..accounts.waitlist import WaitlistService, waitlist_config_from_env
from ..api.computers import installer
from ..api.deps import AppContext
from ..chat.provider_health import probe_chat_integration, provision_chat_integration
from ..collaboration.thread_queue.dispatcher import ThreadQueueDispatcher
from ..computer import load as computer_load
from ..connections.service import ConnectionService
from ..core import deploy_config
from ..core.connections import connections_config_from_env
from ..core.settings import AppSettings, RateLimit
from ..core.thread_queue import THREAD_QUEUE_READY_PREFIX
from ..daemon_registry.node_backend import ServerDaemonNodeBackend
from ..daemon_registry.registry import DaemonNodeRegistry
from ..execution.lifecycle import ExecutionLifecycleService
from ..migrations_runtime.abandoned_sessions import settle_abandoned_sessions_at_startup
from ..migrations_runtime.default_agents import seed_default_agents_at_startup
from ..migrations_runtime.startup import (
    migrate_legacy_computer_ids,
    repair_records_before_serving,
)
from ..migrations_runtime.task_capacity import requeue_capacity_waits
from ..notifications.decision_email import DecisionEmailWorker
from ..notifications.mailer import NullMailer, mailer_from_env
from ..realtime.event_notifier import (
    CONTROL_PLANE_NOTIFICATION_CHANNEL,
    KeyedEventNotifier,
    daemon_command_key,
    database_notification_bridge,
    session_event_key,
    workspace_response_key,
)
from ..security.password_resets import password_reset_store_for
from ..security.rate_limit import AuthRateLimiter
from ..tasks.flow import wip_limit
from .runtime import BackgroundServices, build_workers
from .stores import Stores, build_stores


@dataclass(frozen=True)
class ControlPlane:
    context: AppContext
    workers: BackgroundServices

    @asynccontextmanager
    async def lifespan(self, mode: Literal["embedded", "external", "worker"]) -> AsyncIterator[None]:
        """The API and worker listen for changes. Only the dispatch owner drains the queue."""
        ctx = self.context
        ingest_only = ctx.settings.http_role == "daemon-ingest"
        embedded = mode == "embedded" and not ingest_only
        if not ingest_only:
            installer.warn_if_bundle_stale(ctx.settings.computer_bundle)
        async with AsyncExitStack() as cleanup:
            cleanup.callback(ctx.control_plane_notifier.close)
            cleanup.callback(ctx.computer_loads.close)
            try:
                # Register stops immediately so a partial startup still unwinds in reverse.
                if not ingest_only and ctx.notification_bridge is not None:
                    ctx.notification_bridge.start()
                    cleanup.push_async_callback(ctx.notification_bridge.stop)
                if embedded:
                    for service in self.workers.jobs().values():
                        if service is not None:
                            service.start()
                            cleanup.push_async_callback(service.stop)
                scheduler = self.workers.scheduler
                if scheduler and (embedded or mode == "worker"):
                    await cleanup.enter_async_context(scheduler.thread_queue.wakeups())
                yield
            finally:
                logger.info("Relay backend graceful shutdown started", pid=os.getpid(),
                            reason="lifespan_shutdown; platform cause unknown")
        logger.info("Relay backend graceful shutdown completed", pid=os.getpid())


def build_control_plane(root_dir: Path, settings: AppSettings) -> ControlPlane:
    _validate_deploy_config(settings)
    logger.info("Relay backend starting", root_dir=str(root_dir), pid=os.getpid(),
                deployment_id=os.environ.get("RAILWAY_DEPLOYMENT_ID"),
                revision=os.environ.get("RAILWAY_GIT_COMMIT_SHA"))
    stores = build_stores(root_dir, managed_node_provider=settings.managed_node_provider)
    # One mailer for every transactional email; a half-configured mail setup
    # fails startup here rather than silently dropping invites and resets.
    mailer = mailer_from_env()
    waitlist = WaitlistService(stores.waitlist, mailer, config=waitlist_config_from_env())
    password_reset = PasswordResetService(
        password_reset_store_for(stores.auth), mailer, config=password_reset_config_from_env()
    )
    notifier = KeyedEventNotifier()
    engine = stores.sessions.engine
    loads = computer_load.ComputerLoads(
        partial(computer_load.broadcast, engine) if engine.dialect.name == "postgresql" else None
    )
    thread_queue: ThreadQueueDispatcher | None = None

    def publish_change(key: str) -> None:
        if key.startswith(computer_load.PREFIX):
            loads.accept(key)
        elif key.startswith(THREAD_QUEUE_READY_PREFIX):
            if thread_queue is not None:
                thread_queue.wake(key.removeprefix(THREAD_QUEUE_READY_PREFIX))
        else:
            notifier.publish(key)

    notification_bridge = database_notification_bridge(stores.sessions, notifier, publish=publish_change)
    _publish_store_changes(stores, notifier)
    backend = _build_backend(stores, settings)
    registry = backend.registry
    mail_origin = deploy_config.trusted_web_origin()
    decision_email = DecisionEmailWorker(
        stores.notifications, stores.auth, stores.sessions, stores.tasks, mailer, mail_origin,
    ) if mail_origin and not isinstance(mailer, NullMailer) else None
    context = AppContext(
        session_store=stores.sessions,
        task_store=stores.tasks,
        daemon_store=stores.daemon,
        chat_store=stores.chat,
        registry=registry,
        backend=backend,
        auth_store=stores.auth,
        managed_node_store=stores.managed_nodes,
        agent_store=stores.agents,
        team_store=stores.teams,
        project_store=stores.projects,
        skill_store=stores.skills,
        agent_placement_store=stores.placements,
        profile_image_store=stores.profile_images,
        org_settings_store=stores.org_settings,
        control_plane_notifier=notifier,
        computer_loads=loads,
        today=settings.scheduler_today,
        settings=settings,
        automation_store=stores.automations,
        notification_store=stores.notifications,
        execution_lifecycle=ExecutionLifecycleService(registry, stores.chat),
        notification_bridge=notification_bridge,
        waitlist=waitlist,
        password_reset=password_reset,
        auth_rate_limiter=AuthRateLimiter(),
        automation_webhook_limiter=_rate_limiter(settings.automation_webhook_limit),
        automation_webhook_failure_limiter=_rate_limiter(settings.automation_webhook_failure_limit),
        waitlist_rate_limiter=_rate_limiter(settings.waitlist_limit),
        password_reset_rate_limiter=_rate_limiter(settings.password_reset_limit),
        thread_image_rate_limiter=_rate_limiter(settings.thread_image_limit),
        chat_probe=probe_chat_integration,
        chat_provision=provision_chat_integration,
        # Keep the store for credential cleanup without enabling authorization.
        github_connection=GitHubConnectionService(stores.github, None),
        connections=backend.connections,
        decision_email_available=decision_email is not None,
    )
    workers = build_workers(context, stores, decision_email=decision_email)
    if workers.scheduler is not None:
        thread_queue = workers.scheduler.thread_queue
        stores.daemon.set_thread_queue_listener(
            publish_change, database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
        )
    return ControlPlane(context, workers)


def _build_backend(stores: Stores, settings: AppSettings) -> ServerDaemonNodeBackend:
    """Requeue capacity waits before registration, then repair against the wired registry."""
    repair = settings.startup_repairs_enabled and settings.http_role != "daemon-ingest"
    if repair:
        requeue_capacity_waits(task_store=stores.tasks)
    bundled_client_version = partial(
        installer.bundle_client_version,
        installer.bundle_path(settings.computer_bundle),
    )
    registry = DaemonNodeRegistry(
        stores.sessions,
        stores.daemon,
        task_store=stores.tasks,
        project_store=stores.projects,
        notification_store=stores.notifications,
        bundled_client_version=bundled_client_version,
    )
    configs, key = connections_config_from_env()
    connections = ConnectionService(stores.connections, configs, key)
    backend = ServerDaemonNodeBackend(
        registry,
        agent_store=stores.agents,
        agent_placement_store=stores.placements,
        skill_store=stores.skills,
        team_store=stores.teams,
        project_store=stores.projects,
        connections=connections,
    )
    if repair:
        repair_records_before_serving(
            team_store=stores.teams, agent_store=stores.agents, agent_placement_store=stores.placements,
            task_store=stores.tasks, registry=registry,
        )
        migrate_legacy_computer_ids(
            agent_store=stores.agents, agent_placement_store=stores.placements, registry=registry
        )
        settle_abandoned_sessions_at_startup(session_store=stores.sessions, daemon_store=stores.daemon)
        seed_default_agents_at_startup(
            engine=stores.sessions.engine,
            agent_store=stores.agents,
            agent_placement_store=stores.placements,
            registry=registry,
            auth_store=stores.auth,
        )
    return backend


def _rate_limiter(limit: RateLimit) -> AuthRateLimiter:
    return AuthRateLimiter(attempts=limit.attempts, window_seconds=limit.window_seconds)


def _validate_deploy_config(settings: AppSettings) -> None:
    wip_limit()  # Validate the shared admission policy before starting services.
    deploy_config.public_backend_url()  # Fail before enrollment can emit a bad URL.
    deploy_config.public_web_url()
    secrets = deploy_config.edge_secrets()  # Fail before a weak origin lock goes live.
    if settings.http_role == "daemon-ingest" and not secrets:
        raise ValueError("RELAY_EDGE_SECRET is required for the daemon-ingest HTTP role.")
    deploy_config.client_ip_header()


def _publish_store_changes(stores: Stores, notifier: KeyedEventNotifier) -> None:
    """Wake waiting requests (SSE, daemon long-polls) when a store commits."""
    stores.sessions.set_event_listener(
        lambda session_id: notifier.publish(session_event_key(session_id)),
        database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
    )
    stores.projects.proposal_changes.attach(
        notifier.publish, database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
    )
    stores.tasks.set_thread_activity_listener(
        notifier.publish, database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
    )
    stores.daemon.set_command_listener(
        lambda node_id: notifier.publish(daemon_command_key(node_id)),
        database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
    )
    stores.daemon.set_workspace_listener(
        lambda command_id: notifier.publish(workspace_response_key(command_id)),
        database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
    )
