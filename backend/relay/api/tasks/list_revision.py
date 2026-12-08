"""Evaluate directory validators before hydrating or serializing a page."""

from collections.abc import Callable
from datetime import datetime
import json
from typing import Any

from fastapi import Request
from fastapi.responses import JSONResponse, Response

from ...persistence.task.list_revision import directory_revision
from ..conditional_get import CACHE_CONTROL, etag_matches, request_validator, weak_etag
from ..deps import AppContext


def read_task_directory(
    request: Request, ctx: AppContext, owner: str, read: Callable[[], dict[str, Any]], *,
    today: str | None = None, automation_now: datetime | None = None, computer: bool = False,
    assignee_names: bool = False, include_flow: bool = False,
) -> Response:
    # The stamp and response describe the same database snapshot.
    with ctx.session_store.summary_read_scope():
        revision = directory_revision(
            ctx.task_store.engine, owner, automation_now=automation_now, computer=computer,
            assignee_names=assignee_names, include_flow=include_flow,
        )
        query = [item for item in request.query_params.multi_items() if item[0] != "relayRevision"]
        etag = weak_etag(json.dumps([1, owner, today, query, revision], default=str).encode())
        headers = {"ETag": etag.decode(), "Cache-Control": CACHE_CONTROL.decode()}
        if etag_matches(request_validator(request), etag):
            return Response(status_code=304, headers=headers)
        payload = read()
    if include_flow:
        occupied, limit = revision[-2:]
        payload.update(
            flowPolicy={"wipLimit": limit, "scope": "user"},
            flowUsage={"userId": owner, "occupied": occupied},
        )
    return JSONResponse(payload, headers=headers)
