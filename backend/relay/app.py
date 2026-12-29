"""Compose the HTTP backend around the shared Relay control plane."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, nullcontext
from dataclasses import fields
from pathlib import Path

from fastapi import FastAPI
from starlette.routing import Route

from .api.contract import API_DOCS_PATH, API_OPENAPI_PATH, API_REDOC_PATH
from .bootstrap.control_plane import ControlPlane, build_control_plane
from .bootstrap.http import install_http_edge
from .bootstrap.routes import mount_routes
from .core.environment import DEFAULT_RELAY_DATA_DIR, load_backend_env
from .core.settings import AppSettings
from .mcp.http import RelayMcpHttp

load_backend_env()


def create_app(
    root_dir: str | Path = DEFAULT_RELAY_DATA_DIR,
    *,
    background_mode: str | None = None,
    mount_http: bool = True,
) -> FastAPI:
    settings = AppSettings.from_env()  # Every bad value at once, before any service starts.
    mode = background_mode if background_mode is not None else settings.background_mode
    if mode not in ("embedded", "external"):
        raise ValueError("background_mode must be embedded or external.")
    plane = build_control_plane(Path(root_dir), settings)
    ingest_only = settings.http_role == "daemon-ingest"
    public_api = mount_http and not ingest_only
    mcp_http = RelayMcpHttp(plane.context) if public_api else None

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with (
            plane.lifespan("embedded" if mode == "embedded" else "external"),
            mcp_http.run() if mcp_http is not None else nullcontext(),
        ):
            yield

    app = FastAPI(
        title="Relay backend",
        version="0.1.0",
        lifespan=lifespan,
        docs_url=API_DOCS_PATH if public_api else None,
        openapi_url=API_OPENAPI_PATH if public_api else None,
        redoc_url=API_REDOC_PATH if public_api else None,
    )
    _publish_state(app, plane)
    if mount_http:
        install_http_edge(app, ingest_concurrency=settings.daemon_ingest_concurrency if ingest_only else None)
        if mcp_http is not None:
            # The exact transport route precedes the web catch-all.
            app.router.routes.append(Route("/api/v1/mcp", mcp_http, methods=["GET", "POST", "DELETE"]))
        mount_routes(app, settings)
    return app


def _publish_state(app: FastAPI, plane: ControlPlane) -> None:
    """Routes use the context. Keep the individual objects available to the CLI and tests."""
    state = app.state
    state.context = plane.context
    for field in fields(plane.context):
        setattr(state, field.name, getattr(plane.context, field.name))
    workers = plane.workers
    state.task_scheduler = workers.scheduler
    state.computer_notifications = workers.computer_notifications
    state.artifact_indexer = workers.artifact_indexer
    state.artifact_deletion = workers.artifact_deletion
    state.decision_email = workers.decision_email
    state.issue_sync = workers.issue_sync
    if workers.report_worker is not None:
        state.report_worker = workers.report_worker
    if workers.connection_poller is not None:
        state.connection_poller = workers.connection_poller
