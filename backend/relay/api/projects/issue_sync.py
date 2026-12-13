"""Only a signed-in Project owner can enable read-only GitHub Issue sync."""

from typing import Any

from fastapi import APIRouter, HTTPException, Request

from ...core.connections import ConnectionError
from ...persistence.project.issue_sync import IssueSyncStore
from ...projects.issue_sync import repository_id
from ...security.request_auth import require_user_session
from ...tasks.github_issues import GitHubError, GitHubIssueClient, parse_repository
from ..bodies import JsonBodyDep
from ..deps import AppContext, AppContextDep
from .access import owned_workspace_project, project_for_owner

router = APIRouter()
PATH = "/projects/{project_id}/github-issue-sync"


def _owner(request: Request, ctx: AppContext, project_id: str) -> str:
    account = require_user_session(request, ctx.auth_store)
    owner = str(account.get("userId") or account["id"])
    owned_workspace_project(ctx, {"userId": owner, "isAdmin": False}, project_id)
    return owner


def _response(store: IssueSyncStore, project_id: str) -> dict[str, Any]:
    row = store.read(project_id)
    if not row:
        return {"sync": None}
    return {"sync": {
        "linked": store.linked_count(project_id), "scannedPages": row["page"] - 1,
        "connectionId": row["connection_id"], "repository": row["repository"],
        "status": row["status"], "lastSyncAt": row["last_sync"], "error": row["error"],
    }}


@router.get(PATH)
def get_sync(request: Request, project_id: str, ctx: AppContextDep) -> dict[str, Any]:
    _owner(request, ctx, project_id)
    return _response(IssueSyncStore(ctx.task_store.engine), project_id)


@router.put(PATH)
def enable_sync(request: Request, project_id: str, ctx: AppContextDep, *, _request_body: JsonBodyDep) -> dict[str, Any]:
    owner = _owner(request, ctx, project_id)
    project_for_owner(ctx, project_id, owner, require_enabled=True)
    connection = _request_body.get("connectionId")
    if (set(_request_body) != {"connectionId", "repository"} or not isinstance(connection, str)
            or not connection.strip() or len(connection) > 200):
        raise HTTPException(400, "github_connection_invalid")
    if ctx.connections is None:
        raise HTTPException(503, "connections_not_configured")
    try:
        repo = parse_repository(_request_body.get("repository"))
        token = ctx.connections.github_import_token(owner, connection)
        with GitHubIssueClient(token=token) as client:
            repo_id = repository_id(client, repo)
    except (ConnectionError, GitHubError) as error:
        raise HTTPException(error.status, error.code) from error
    store = IssueSyncStore(ctx.task_store.engine)
    if not store.enable(project_id, owner, connection, repo.full_name, repo_id):
        raise HTTPException(409, "github_sync_already_configured")
    return _response(store, project_id)


@router.delete(PATH)
def disable_sync(request: Request, project_id: str, ctx: AppContextDep) -> dict[str, Any]:
    _owner(request, ctx, project_id)
    IssueSyncStore(ctx.task_store.engine).disable(project_id)
    return {"sync": None}
