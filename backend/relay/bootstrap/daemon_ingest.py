"""Bound daemon report requests before they use a worker thread or read a body."""

import asyncio
import re

from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ..api.contract import API_PREFIX

_BODY_TIMEOUT_SECONDS = 30
_RETRY_HEADERS = {"Retry-After": "1", "Cache-Control": "no-store"}
_REPORT_PATH = re.compile(rf"{API_PREFIX}/daemon-nodes/([^/]+)/(?:events|reports)")


class DaemonIngestMiddleware:
    def __init__(self, app: ASGIApp, *, concurrency: int) -> None:
        self.app = app
        self.concurrency = concurrency
        self.active_nodes: set[str] = set()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        match = (_REPORT_PATH.fullmatch(scope["path"])
                 if scope["type"] == "http" and scope["method"] == "POST" else None)
        if match is None:
            await self.app(scope, receive, send)
            return

        node_id = match[1]
        # Same-Computer ingest serializes on the registry's node lock anyway.
        # Admission and cleanup run on the request event loop.
        if node_id in self.active_nodes or len(self.active_nodes) >= self.concurrency:
            response = JSONResponse(
                {"detail": "Daemon report processing is busy. Retry shortly."},
                status_code=503,
                headers=_RETRY_HEADERS,
            )
            await response(scope, receive, send)
            return

        # Share one deadline across chunks. Only interrupt body reads, never
        # authorization or a report transaction running in the thread pool.
        deadline: float | None = None

        async def receive_body() -> Message:
            nonlocal deadline
            if deadline is None:
                deadline = asyncio.get_running_loop().time() + _BODY_TIMEOUT_SECONDS
            timeout = asyncio.timeout_at(deadline)
            try:
                async with timeout:
                    return await receive()
            except TimeoutError as error:
                if not timeout.expired():
                    raise
                raise HTTPException(503, "Daemon upload timed out. Retry shortly.", headers=_RETRY_HEADERS) from error

        self.active_nodes.add(node_id)
        try:
            await self.app(scope, receive_body, send)
        finally:
            self.active_nodes.remove(node_id)
