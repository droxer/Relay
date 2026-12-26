from __future__ import annotations

import os

from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager, nullcontext
from functools import partial
from pathlib import Path
from dataclasses import fields
from typing import Any, cast

from fastapi import FastAPI
from starlette.routing import Route
from loguru import logger

from .api.accounts import (
    auth as auth_routes,
    github as github_connection_routes,
    home_stats as home_stats_routes,
    notifications as notification_routes,
    password_reset as password_reset_routes,
    profile_images as profile_image_routes,
    tags as tag_catalog_routes,
    users as admin_user_routes,
    waitlist as waitlist_routes,
)
from .api.admin import dashboard as admin_dashboard_routes, settings as admin_settings_routes
from .api.agents import (
    agents as agent_routes,
    default_agents as default_agent_routes,
    roster as agent_roster_routes,
    skills as skill_routes,
    teams as team_routes,
)
from .api.chat import project_bots as project_bot_chat_routes
from .api.chat import gateway as chat_gateway_routes, integrations as chat_integration_routes
from .api.connections import routes as connection_routes, tools as connection_tools_routes
from .connections.service import ConnectionService
from .mcp.http import RelayMcpHttp
from .api.computers import (
    admin_nodes as admin_node_routes,
    daemon_wire as daemon_wire_routes,
    daemon_reports as daemon_report_routes,
    device_authorizations as device_authorization_routes,
    enrollment as enrollment_routes,
    installer as computer_installer_routes,
    managed_nodes as managed_node_routes,
    node_workspace as node_workspace_routes,
    sandboxes as sandbox_routes,
    user_nodes as user_node_routes,
)
from .api.projects import issue_sync as issue_sync_routes
from .api.projects.access import project_session_fields
from .api.tasks.payloads import request_reader
from .api.chat.report_worker import ReportWorker
from .projects.issue_sync import IssueSyncWorker
from .automations.connection_events import ConnectionPoller
from .api.projects import plan as project_plan_routes
from .api.projects import projects as project_routes
from .api.projects import setup as project_setup_routes
from .api.projects import manager as project_manager_routes
from .api.projects import mcp as project_mcp_routes
from .api.tasks import (
    attachments as task_attachment_routes,
    automations as automation_routes,
    history as task_history_routes,
    prerequisites as task_prerequisite_routes,
    records as task_record_routes,
    runs as task_run_routes,
    workspace_files as task_workspace_routes,
)
from .api.threads import (
    artifacts as thread_artifact_routes,
    attachments as thread_attachment_routes,
    decisions as thread_decision_routes,
    workflow_decisions as thread_workflow_decision_routes,
    events as thread_event_routes,
    handoff_record as thread_handoff_record_routes,
    lifecycle as thread_lifecycle_routes,
    messages as thread_message_routes,
    reads as thread_read_routes,
)
from .api.agents import workflow_gates as workflow_gate_routes
from .api.projects import workflows as project_workflow_routes
from .api.projects import workflow_runs as project_workflow_run_routes
from .api.agents import workflows as workflow_definition_routes
from .api.web import routes as web_routes
from .api.conditional_get import ConditionalGetMiddleware
from .bootstrap.daemon_ingest import DaemonIngestMiddleware
from .api.deps import AppContext
from .api.contract import (
    API_DOCS_PATH,
    API_OPENAPI_PATH,
    API_PREFIX,
    API_REDOC_PATH,
    API_VERSION,
    api_router_groups,
    include_api_router,
)
from .chat.provider_health import probe_chat_integration, provision_chat_integration
from .core import deploy_config
from .core.environment import load_backend_env
from .daemon_registry.registry import DaemonNodeRegistry
from .daemon_registry.node_backend import ServerDaemonNodeBackend
from .core.environment import DEFAULT_RELAY_DATA_DIR
from .notifications.watcher import ComputerNotificationWatcher, watch_interval_from_env
from .security.edge import EdgeOriginGuardMiddleware
from .security.rate_limit import AuthRateLimiter
from .persistence.chat.store import DatabaseChatIntegrationStore
from .computer import load as computer_load
from .realtime.event_notifier import (
    CONTROL_PLANE_NOTIFICATION_CHANNEL,
    KeyedEventNotifier,
    PostgresNotificationBridge,
    daemon_command_key,
    database_notification_bridge,
    session_event_key,
    workspace_response_key,
)
from .accounts.password_reset import PasswordResetService, password_reset_config_from_env
from .security.password_resets import password_reset_store_for
from .notifications.decision_email import DecisionEmailWorker
from .notifications.mailer import NullMailer, mailer_from_env
from .accounts.waitlist import WaitlistService
from .tasks.flow import wip_limit
from .execution.lifecycle import ExecutionLifecycleService
from .execution.artifact_indexing import ArtifactIndexWorker
from .execution.artifact_deletion import ArtifactDeletionWorker
from .core.settings import AppSettings
from .migrations_runtime.default_agents import seed_default_agents_at_startup
from .migrations_runtime.abandoned_sessions import settle_abandoned_sessions_at_startup
from .migrations_runtime.task_capacity import requeue_capacity_waits
from .migrations_runtime.startup import (
    migrate_legacy_computer_ids,
    repair_records_before_serving,
)
from .bootstrap.http import (
    CookieRequestGuardMiddleware,
    SecurityHeadersMiddleware,
    ServerTimingMiddleware,
    unhandled_error,
    configure_cors,
)
from .bootstrap.stores import (
    connection_service_from_env,
    github_connection_service_from_env,
    waitlist_service_from_env,
    Stores,
    build_stores,
)
from .collaboration.thread_queue.dispatcher import ThreadQueueDispatcher
from .core.thread_queue import THREAD_QUEUE_READY_PREFIX
from .bootstrap.runtime import rate_limiter, task_scheduler_from_env

load_backend_env()

WEB_UI_PATH = "/"


def create_app(
    root_dir: str | Path = DEFAULT_RELAY_DATA_DIR,
    *,
    background_mode: str | None = None,
    mount_http: bool = True,
) -> FastAPI:
    settings = AppSettings.from_env()  # Every bad value at once, before any service starts.
    _validate_deploy_config()
    ingest_only = settings.http_role == "daemon-ingest"
    if ingest_only and not deploy_config.edge_secrets():
        raise ValueError("RELAY_EDGE_SECRET is required for the daemon-ingest HTTP role.")
    # "external": a separate `relay worker` owns the scheduler, recovery, and
    # computer-notification loops, so this process starts none of them.
    mode = background_mode if background_mode is not None else settings.background_mode
    if mode not in ("embedded", "external"):
        raise ValueError("background_mode must be embedded or external.")
    if ingest_only:
        mode = "external"
    root_dir = Path(root_dir)
    logger.info("Relay backend starting", root_dir=str(root_dir), pid=os.getpid(),
                deployment_id=os.environ.get("RAILWAY_DEPLOYMENT_ID"),
                revision=os.environ.get("RAILWAY_GIT_COMMIT_SHA"))
    stores = build_stores(root_dir, managed_node_provider=settings.managed_node_provider)
    # One mailer for every transactional email; a half-configured mail setup
    # fails startup here rather than silently dropping invites and resets.
    mailer = mailer_from_env()
    waitlist = waitlist_service_from_env(mailer)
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
    if settings.startup_repairs_enabled and not ingest_only:
        requeue_capacity_waits(task_store=stores.tasks)
    bundled_client_version = partial(
        computer_installer_routes.bundle_client_version,
        computer_installer_routes.bundle_path(settings.computer_bundle),
    )
    registry = DaemonNodeRegistry(
        stores.sessions,
        stores.daemon,
        task_store=stores.tasks,
        project_store=stores.projects,
        notification_store=stores.notifications,
        bundled_client_version=bundled_client_version,
    )
    connections = connection_service_from_env()
    backend = ServerDaemonNodeBackend(
        registry,
        agent_store=stores.agents,
        agent_placement_store=stores.placements,
        skill_store=stores.skills,
        team_store=stores.teams,
        project_store=stores.projects,
        connections=connections,
    )
    if settings.startup_repairs_enabled and not ingest_only:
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
    scheduler = task_scheduler_from_env(
        settings=settings,
        session_store=stores.sessions,
        automation_store=stores.automations,
        task_store=stores.tasks,
        registry=registry,
        backend=backend,
        team_store=stores.teams,
        project_store=stores.projects,
        managed_node_store=stores.managed_nodes,
        org_settings_store=stores.org_settings,
        today=settings.scheduler_today,
    )
    if scheduler is None:
        # Without a scheduler nothing drains the automation outbox.
        stores.tasks.emit_automation_events = False
        stores.sessions.emit_automation_events = False
    execution_lifecycle = ExecutionLifecycleService(registry, stores.chat)
    computer_notifications = ComputerNotificationWatcher(
        registry, stores.auth, stores.notifications, interval_seconds=watch_interval_from_env(),
        bundled_client_version=bundled_client_version,
    )
    mail_origin = deploy_config.trusted_web_origin()
    decision_email = DecisionEmailWorker(
        stores.notifications, stores.auth, stores.sessions, stores.tasks, mailer, mail_origin,
    ) if mail_origin and not isinstance(mailer, NullMailer) else None
    artifact_indexer = (
        ArtifactIndexWorker(
            stores.sessions,
            interval_seconds=settings.artifact_index_interval_seconds,
            lease_seconds=settings.artifact_index_lease_seconds,
            max_attempts=settings.artifact_index_max_attempts,
        )
        if settings.artifact_index_enabled
        else None
    )
    artifact_deletion = (
        ArtifactDeletionWorker(stores.sessions, retention_days=settings.artifact_delete_retention_days)
        if stores.blob is not None else None
    )
    loops = (
        (execution_lifecycle, computer_notifications, decision_email, artifact_indexer, artifact_deletion, scheduler)
        if mode == "embedded" else ()
    )
    services = [service for service in (notification_bridge, *loops) if service and not ingest_only]

    mcp_http: RelayMcpHttp | None = None

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        if not ingest_only:
            computer_installer_routes.warn_if_bundle_stale(settings.computer_bundle)
        async with AsyncExitStack() as cleanup:
            # Register each stop immediately. A later startup or shutdown
            # failure must still unwind earlier workers before the notifier.
            cleanup.callback(notifier.close)
            cleanup.callback(loads.close)
            try:
                for service in services:
                    service.start()
                    cleanup.push_async_callback(service.stop)
                queue_wakeups = thread_queue.wakeups() if mode == "embedded" and thread_queue else nullcontext()
                async with queue_wakeups, mcp_http.run() if mcp_http is not None else nullcontext():
                    yield
            finally:
                logger.info("Relay backend graceful shutdown started", pid=os.getpid(),
                            reason="lifespan_shutdown; platform cause unknown")
        logger.info("Relay backend graceful shutdown completed", pid=os.getpid())

    app = FastAPI(
        title="Relay backend",
        version="0.1.0",
        lifespan=lifespan,
        docs_url=API_DOCS_PATH if mount_http and not ingest_only else None,
        openapi_url=API_OPENAPI_PATH if mount_http and not ingest_only else None,
        redoc_url=API_REDOC_PATH if mount_http and not ingest_only else None,
    )
    _publish_state(
        app,
        settings=settings,
        stores=stores,
        registry=registry,
        backend=backend,
        scheduler=scheduler,
        execution_lifecycle=execution_lifecycle,
        computer_notifications=computer_notifications,
        notifier=notifier,
        notification_bridge=notification_bridge,
        computer_loads=loads,
        waitlist=waitlist,
        password_reset=password_reset,
        connections=connections,
        artifact_indexer=artifact_indexer,
        artifact_deletion=artifact_deletion,
        decision_email=decision_email,
    )
    app.state.issue_sync = IssueSyncWorker(
        app.state.context, request_reader(), partial(project_session_fields, app.state.context),
    )
    if mode == "embedded" and not ingest_only:
        services.append(app.state.issue_sync)
    if scheduler is not None:
        app.state.report_worker = ReportWorker(app.state.context)
        if mode == "embedded" and not ingest_only:
            services.append(app.state.report_worker)
        if scheduler.automations and connections and connections.configs:
            app.state.connection_poller = ConnectionPoller(scheduler.automations)
            if mode == "embedded" and not ingest_only:
                services.append(app.state.connection_poller)
        thread_queue = ThreadQueueDispatcher(app.state.context)
        scheduler.thread_queue = thread_queue
        stores.daemon.set_thread_queue_listener(
            publish_change, database_channel=CONTROL_PLANE_NOTIFICATION_CHANNEL,
        )
    if mount_http:
        _install_http_edge(app, ingest_concurrency=settings.daemon_ingest_concurrency if ingest_only else None)
        if not ingest_only:
            mcp_http = RelayMcpHttp(app.state.context)
            # The exact transport route precedes the web catch-all and the
            # legacy JSON routes retain their own distinct paths.
            app.router.routes.append(Route("/api/v1/mcp", mcp_http, methods=["GET", "POST", "DELETE"]))
        _mount_routes(app, settings)
    return app


def _validate_deploy_config() -> None:
    wip_limit()  # Validate the shared admission policy before starting services.
    deploy_config.public_backend_url()  # Fail before enrollment can emit a bad URL.
    deploy_config.public_web_url()
    deploy_config.edge_secrets()  # Fail before a weak origin lock goes live.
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


def _install_http_edge(app: FastAPI, *, ingest_concurrency: int | None = None) -> None:
    app.add_exception_handler(Exception, unhandled_error)
    # Innermost of these, so SecurityHeadersMiddleware sees the polled lists'
    # `private, no-cache` and leaves it instead of forcing no-store.
    app.add_middleware(ConditionalGetMiddleware)
    app.add_middleware(ServerTimingMiddleware)
    app.add_middleware(CookieRequestGuardMiddleware)
    app.add_middleware(SecurityHeadersMiddleware)
    configure_cors(app)
    if ingest_concurrency is not None:
        app.add_middleware(DaemonIngestMiddleware, concurrency=ingest_concurrency)
    if deploy_config.edge_secrets():
        # Added last so it runs first: nothing behind it sees an unproven request.
        app.add_middleware(EdgeOriginGuardMiddleware)


def _publish_state(
    app: FastAPI,
    *,
    settings: AppSettings,
    stores: Stores,
    registry: DaemonNodeRegistry,
    backend: ServerDaemonNodeBackend,
    scheduler: Any,
    execution_lifecycle: ExecutionLifecycleService,
    computer_notifications: ComputerNotificationWatcher,
    notifier: KeyedEventNotifier,
    notification_bridge: PostgresNotificationBridge | None,
    computer_loads: computer_load.ComputerLoads,
    waitlist: WaitlistService,
    password_reset: PasswordResetService,
    connections: ConnectionService,
    artifact_indexer: ArtifactIndexWorker | None = None,
    artifact_deletion: ArtifactDeletionWorker | None = None,
    decision_email: DecisionEmailWorker | None = None,
) -> None:
    """Build the one ``AppContext`` request handlers read (see api/deps.py).

    The individual ``app.state`` attributes below are the same objects the
    context holds, kept for the CLI and tests; API modules read only the
    context, so replacing one of these attributes after startup does not
    reach a route — replace ``app.state.context`` instead.
    """
    context = AppContext(
        session_store=stores.sessions,
        task_store=stores.tasks,
        daemon_store=stores.daemon,
        chat_store=cast(DatabaseChatIntegrationStore, stores.chat),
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
        computer_loads=computer_loads,
        today=settings.scheduler_today,
        settings=settings,
        automation_store=stores.automations,
        notification_store=stores.notifications,
        execution_lifecycle=execution_lifecycle,
        notification_bridge=notification_bridge,
        waitlist=waitlist,
        password_reset=password_reset,
        auth_rate_limiter=AuthRateLimiter(),
        automation_webhook_limiter=rate_limiter(settings.automation_webhook_limit),
        automation_webhook_failure_limiter=rate_limiter(settings.automation_webhook_failure_limit),
        waitlist_rate_limiter=rate_limiter(settings.waitlist_limit),
        password_reset_rate_limiter=rate_limiter(settings.password_reset_limit),
        thread_image_rate_limiter=rate_limiter(settings.thread_image_limit),
        chat_probe=probe_chat_integration,
        chat_provision=provision_chat_integration,
        github_connection=github_connection_service_from_env(),
        connections=connections,
        decision_email_available=decision_email is not None,
    )
    state = app.state
    state.context = context
    for field in fields(context):
        setattr(state, field.name, getattr(context, field.name))
    state.task_scheduler = scheduler
    state.computer_notifications = computer_notifications
    state.artifact_indexer = artifact_indexer
    state.artifact_deletion = artifact_deletion
    state.decision_email = decision_email

# Order matters: within each router group, a route registered earlier wins a
# path both could match. A domain split across modules lists its routers in
# the order its routes were declared.
DAEMON_INGEST_ROUTERS = (daemon_wire_routes.event_router, daemon_report_routes.router)

API_ROUTERS = (
    project_workflow_routes.router,
    project_workflow_run_routes.router,
    connection_routes.router,
    connection_tools_routes.router,
    automation_routes.router,
    auth_routes.router,
    home_stats_routes.router,
    device_authorization_routes.router,
    default_agent_routes.router,
    agent_roster_routes.router,
    agent_routes.router,
    team_routes.router,
    issue_sync_routes.router,
    project_routes.router,
    project_setup_routes.router,
    project_manager_routes.router,
    project_mcp_routes.router,
    project_plan_routes.router,
    skill_routes.router,
    node_workspace_routes.router,
    admin_settings_routes.router,
    admin_user_routes.router,
    admin_node_routes.router,
    chat_integration_routes.router,
    admin_dashboard_routes.router,
    chat_gateway_routes.router,
    project_bot_chat_routes.router,
    thread_attachment_routes.router,
    thread_message_routes.router,
    task_attachment_routes.router,
    task_record_routes.router,
    task_prerequisite_routes.router,
    task_run_routes.router,
    task_history_routes.router,
    task_workspace_routes.router,
    thread_read_routes.router,
    thread_lifecycle_routes.router,
    thread_decision_routes.router,
    thread_workflow_decision_routes.router,
    workflow_gate_routes.router,
    workflow_definition_routes.router,
    thread_event_routes.router,
    thread_artifact_routes.router,
    thread_handoff_record_routes.router,
    sandbox_routes.router,
    user_node_routes.router,
    enrollment_routes.router,
    daemon_wire_routes.router,
    *DAEMON_INGEST_ROUTERS,
    managed_node_routes.router,
    notification_routes.router,
    password_reset_routes.router,
    github_connection_routes.router,
    tag_catalog_routes.router,
    waitlist_routes.router,
)


def _mount_routes(app: FastAPI, settings: AppSettings) -> None:
    # Platform health checks run before the app has a database session and must
    # never require auth, so this stays outside the versioned API namespace and
    # reports only liveness.
    @app.get("/healthz", tags=["api"], include_in_schema=False)
    async def healthz() -> dict[str, str]:
        return {"status": "ok", "version": API_VERSION}

    if settings.http_role == "daemon-ingest":
        groups = api_router_groups()
        for router in DAEMON_INGEST_ROUTERS:
            include_api_router(groups, router)
        app.include_router(groups.daemon)
        return

    @app.get("/api", tags=["api"])
    async def api_info() -> dict[str, Any]:
        return {
            "name": "Relay backend",
            "version": API_VERSION,
            "basePath": API_PREFIX,
            "docsPath": API_DOCS_PATH,
            "openapiPath": API_OPENAPI_PATH,
            "redocPath": API_REDOC_PATH,
            "uiPath": "/admin",
            "webUiPath": WEB_UI_PATH,
        }

    groups = api_router_groups()
    for router in API_ROUTERS:
        include_api_router(
            groups,
            router,
            channels_enabled=settings.channels_enabled,
            waitlist_enabled=settings.waitlist_enabled,
        )
    app.include_router(groups.public)
    app.include_router(groups.admin)
    app.include_router(groups.internal_chat)
    app.include_router(groups.daemon)
    # Stable persisted media locators intentionally remain outside the JSON API
    # namespace because their URLs are persisted data.
    app.include_router(profile_image_routes.router, tags=["profile-images"])
    # Public downloads are served at the API origin, ahead of the SPA fallback.
    app.include_router(computer_installer_routes.router)
    # Registered last: its root catch-all serves the exported web UI and must not
    # shadow the explicit API routes above.
    app.include_router(web_routes.router)
