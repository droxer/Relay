"""HTTP routes in precedence order, including the restricted ingest surface."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI

from ..api.accounts import (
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
from ..api.admin import dashboard as admin_dashboard_routes, settings as admin_settings_routes
from ..api.agents import (
    agents as agent_routes,
    default_agents as default_agent_routes,
    roster as agent_roster_routes,
    skills as skill_routes,
    teams as team_routes,
    workflow_gates as workflow_gate_routes,
    workflows as workflow_definition_routes,
)
from ..api.chat import (
    gateway as chat_gateway_routes,
    integrations as chat_integration_routes,
    project_bots as project_bot_chat_routes,
)
from ..api.computers import (
    admin_nodes as admin_node_routes,
    daemon_reports as daemon_report_routes,
    daemon_wire as daemon_wire_routes,
    device_authorizations as device_authorization_routes,
    enrollment as enrollment_routes,
    installer as computer_installer_routes,
    managed_nodes as managed_node_routes,
    node_workspace as node_workspace_routes,
    sandboxes as sandbox_routes,
    user_nodes as user_node_routes,
)
from ..api.connections import routes as connection_routes, tools as connection_tools_routes
from ..api.contract import (
    API_DOCS_PATH,
    API_OPENAPI_PATH,
    API_PREFIX,
    API_REDOC_PATH,
    API_VERSION,
    api_router_groups,
    include_api_router,
)
from ..api.projects import (
    issue_sync as issue_sync_routes,
    manager as project_manager_routes,
    mcp as project_mcp_routes,
    plan as project_plan_routes,
    projects as project_routes,
    setup as project_setup_routes,
    workflow_runs as project_workflow_run_routes,
    workflows as project_workflow_routes,
)
from ..api.tasks import (
    attachments as task_attachment_routes,
    automations as automation_routes,
    history as task_history_routes,
    prerequisites as task_prerequisite_routes,
    records as task_record_routes,
    runs as task_run_routes,
    workspace_files as task_workspace_routes,
)
from ..api.threads import (
    artifacts as thread_artifact_routes,
    attachments as thread_attachment_routes,
    decisions as thread_decision_routes,
    events as thread_event_routes,
    handoff_record as thread_handoff_record_routes,
    lifecycle as thread_lifecycle_routes,
    messages as thread_message_routes,
    reads as thread_read_routes,
    workflow_decisions as thread_workflow_decision_routes,
)
from ..api.web import routes as web_routes
from ..core.settings import AppSettings

WEB_UI_PATH = "/"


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


def mount_routes(app: FastAPI, settings: AppSettings) -> None:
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
