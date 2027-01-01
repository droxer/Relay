from __future__ import annotations

import json
import os
from dataclasses import replace
from datetime import UTC, datetime
from hashlib import sha256
from threading import Lock
from typing import Any, TypedDict

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from ...persistence.folder_pages import thread_folders
from ...persistence.sql import names_no_uuid_row
from ...persistence.task.list_revision import thread_activity_revision
from ...persistence.workspace import THREAD_GOAL_PREVIEW_LENGTH, ThreadListFilter, ThreadSummaryPosition
from ...security.actor import Actor
from ...sessions.deliberation_export import export_discussion
from ..actors import get_session_header_for_actor, request_actor, request_actor_or_sandbox
from ..bodies import JsonBodyDep
from ..conditional_get import CACHE_CONTROL, etag_matches, request_validator, weak_etag
from ..deps import AppContext, AppContextDep
from ..folder_pages import folder_pages
from ..projects.access import owned_workspace_project
from ..record_cursor import decode_record_cursor, decode_thread_summary_cursor, encode_record_cursor
from .activity import apply_thread_list_activity, read_thread_list_activity
from .projections import (
    agent_for_workspace,
    agent_supervisor_user_id,
    ensure_sessions_managed_affinity,
    session_brief_item,
    task_brief_item,
    user_for_workspace_brief,
    with_chat_providers,
)

router = APIRouter()

ACTIVE_TASK_STATUSES = frozenset(
    {"assigned", "queued", "running", "waiting_for_human", "review", "blocked"}
)
# Process-local hints only. A restart or a different worker costs one full page.
_HEAD_ROWS: dict[tuple[str, bytes], tuple[str, ...]] = {}
_HEAD_LOCK = Lock()
_SUMMARY_REPRESENTATION = ("thread-summary-v3", os.environ.get("RAILWAY_GIT_COMMIT_SHA"))


class WorkspaceScope(TypedDict):
    agent_id: str | None
    team_id: str | None
    project_id: str | None


class ThreadListScope(TypedDict):
    project_id: str | None
    thread_filter: ThreadListFilter | None


def thread_list_position(
    request: Request, *, summary: bool = False,
) -> tuple[int, tuple[datetime, str] | None]:
    limit, cursor = _thread_list_limit_and_cursor(request, summary=summary)
    return limit, decode_record_cursor(cursor) if cursor else None


def _thread_list_limit_and_cursor(
    request: Request, *, summary: bool,
) -> tuple[int, str | None]:
    default, maximum = (100, 200) if summary else (25, 50)
    try:
        requested = int(request.query_params.get("limit") or str(default))
    except ValueError as error:
        raise HTTPException(400, "limit must be an integer.") from error
    return min(max(1, requested), maximum), request.query_params.get("cursor")


def _project_thread_filter(request: Request) -> ThreadListFilter:
    query = (request.query_params.get("q") or "").strip()
    if "\0" in query:
        raise HTTPException(400, "q must be text without null characters.")
    kind = request.query_params.get("kind")
    if kind == "chats":
        return ThreadListFilter(query, "chats")
    if kind == "tasks":
        return ThreadListFilter(query, "tasks")
    if kind is not None and kind != "all":
        raise HTTPException(400, "kind must be all, chats, or tasks.")
    return ThreadListFilter(query, "all")


@router.get("/threads", response_model=dict[str, Any])
def list_sessions(request: Request, ctx: AppContextDep) -> dict[str, Any] | Response:
    summary_view = request.query_params.get("view") == "summary"
    include_activity = summary_view and request.query_params.get("include") == "activity"
    project_id = request.query_params.get("projectId")
    linked_work_filter = project_id is not None and request.query_params.get("kind") in {"chats", "tasks"}
    # Task projections use the same credentials as GET /tasks.
    actor = (request_actor(request, ctx.auth_store) if include_activity or linked_work_filter
             else request_actor_or_sandbox(request, ctx.auth_store, ctx.registry))
    limit, cursor = _thread_list_limit_and_cursor(request, summary=summary_view)
    thread_filter = None
    if project_id is not None:
        project_id = project_id.strip()
        if not project_id:
            raise HTTPException(400, "projectId must not be blank.")
        owned_workspace_project(ctx, actor, project_id)
        thread_filter = _project_thread_filter(request)
    if summary_view and request.query_params.get("relayPreview") == "1":
        thread_filter = replace(thread_filter or ThreadListFilter("", "all"), preview=True)
    scope: ThreadListScope = {"project_id": project_id, "thread_filter": thread_filter}
    if summary_view and include_activity and project_id is None and not cursor:
        pages = folder_pages(request)
        if pages is not None:
            ids, totals = thread_folders(ctx.task_store.engine, actor["userId"], pages, _project_thread_filter(request))
            if not ids:
                return {"sessions": [], "groupTotals": {}, "nextCursor": None}
            scope["thread_filter"] = replace(thread_filter or ThreadListFilter("", "all"), ids=tuple(ids))
            payload = _session_summary_page(ctx, actor, len(ids), None, True, scope)
            return {**payload, "groupTotals": totals}
    if summary_view:
        before = decode_thread_summary_cursor(cursor) if cursor else None
        reuse = before is None and limit <= 20 and request.query_params.get("relayRows") == "1"
        with ctx.session_store.summary_read_scope():
            stamp = ctx.session_store.summary_page_stamp(
                owner_user_id=actor["userId"], limit=limit, before=before, **scope,
            )
            if stamp is not None:
                ids, revision, legacy_ids = stamp
                identities = ctx.registry.daemon_store.historical_managed_node_ids(legacy_ids) if legacy_ids else {}
                home = before is None and project_id is None
                activity_revision = None
                if include_activity:
                    activity_revision = [
                        thread_activity_revision(ctx.task_store.engine, actor["userId"], ids, home=home),
                        actor.get("account", {}).get("homeSnoozes") if home else None,
                    ]
                etag = weak_etag(json.dumps(
                    [_SUMMARY_REPRESENTATION, actor["userId"], project_id,
                     (thread_filter.query, thread_filter.kind, thread_filter.preview) if thread_filter else None, revision, identities, activity_revision],
                    default=str, sort_keys=True,
                ).encode())
                headers = {"ETag": etag.decode("ascii"), "Cache-Control": CACHE_CONTROL.decode("ascii")}
                if etag_matches(request_validator(request), etag):
                    return Response(status_code=304, headers=headers)
                payload = _session_summary_page(ctx, actor, limit, before, include_activity, scope, identities)
                # A final live-to-settled update can still use the previous rows.
                if reuse and request_validator(request):
                    return _summary_delta(request, actor["userId"], payload, etag)
                return JSONResponse(payload, headers=headers)
        payload = _session_summary_page(ctx, actor, limit, before, include_activity, scope)
        return _summary_delta(request, actor["userId"], payload) if reuse else payload
    visible, position = ctx.session_store.list_session_record_page(
        owner_user_id=actor["userId"], limit=limit, before=decode_record_cursor(cursor) if cursor else None, **scope,
    )
    sessions = ensure_sessions_managed_affinity(ctx, visible)
    sessions = ctx.execution_lifecycle.annotate(sessions)
    return {"sessions": with_chat_providers(ctx, sessions), "nextCursor": encode_record_cursor(position) if position else None}


def _summary_delta(request: Request, owner: str, payload: dict[str, Any], etag: bytes | None = None) -> Response:
    """Reuse only rows whose current authorized projection matches the caller's exact page."""
    previous = request_validator(request)
    with _HEAD_LOCK:
        known = _HEAD_ROWS.get((owner, previous))
    if etag is not None and not known:
        return JSONResponse(payload, headers={"ETag": etag.decode("ascii"), "Cache-Control": "no-store"})

    rows = payload["sessions"]
    revisions = tuple(sha256(JSONResponse(row).body).hexdigest()[:32] for row in rows)
    if etag is None:
        etag = weak_etag(bytes(JSONResponse({**payload, "sessions": revisions}).body))
        # Store only hashes, never Thread content. Settled pages use the store's fast stamp.
        with _HEAD_LOCK:
            _HEAD_ROWS[owner, etag] = revisions
            if len(_HEAD_ROWS) > 512:
                del _HEAD_ROWS[next(iter(_HEAD_ROWS))]
    headers = {"ETag": etag.decode("ascii"), "Cache-Control": "no-store"}
    if etag_matches(previous, etag):
        return Response(status_code=304, headers=headers)
    if known:
        indices = {key: i for i, key in enumerate(known)}
        changes = [indices.get(key, row) for key, row in zip(revisions, rows, strict=True)]
        payload = {**payload, "sessions": changes, "baseRevision": previous.decode("ascii")}
    return JSONResponse(payload, headers=headers)


def _mark_goal_previews(rows: list[dict[str, Any]]) -> None:
    for row in rows:
        if len(row["taskGoal"]) > THREAD_GOAL_PREVIEW_LENGTH:
            row["taskGoal"] = row["taskGoal"][:THREAD_GOAL_PREVIEW_LENGTH]
            row["taskGoalTruncated"] = True


def _session_summary_page(
    ctx: AppContext, actor: Actor, limit: int, before: ThreadSummaryPosition | None,
    include_activity: bool, scope: ThreadListScope,
    identities: dict[str, str] | None = None,
) -> dict[str, Any]:
    summaries, next_position = ctx.session_store.list_session_summary_page(
        owner_user_id=actor["userId"], limit=limit, before=before, **scope,
    )
    sessions = ctx.execution_lifecycle.annotate(ensure_sessions_managed_affinity(ctx, summaries, identities=identities))
    rows = [session_brief_item(session) for session in with_chat_providers(ctx, sessions)]
    filters = scope["thread_filter"]
    if filters and filters.preview:
        _mark_goal_previews(rows)
    activity = None
    if include_activity:
        activity = read_thread_list_activity(
            ctx, actor, [row["id"] for row in rows], include_home_count=(
                before is None and scope["project_id"] is None and not (filters and filters.ids)
            ),
        )
    return {
        "sessions": rows,
        "nextCursor": encode_record_cursor(next_position) if next_position else None,
        **(apply_thread_list_activity(rows, activity) if activity is not None else {}),
    }


@router.post("/threads/summary-lookup")
def lookup_summaries(request: Request, ctx: AppContextDep, body: JsonBodyDep) -> dict[str, Any]:
    """Reconcile older active rows or search beyond previews without sending prompts."""
    actor = request_actor(request, ctx.auth_store)
    ids = body.get("ids")
    if not isinstance(ids, list) or not 1 <= len(ids) <= 50 or any(
        not isinstance(key, str) or not key or len(key) > 128 or "\0" in key
        or names_no_uuid_row(ctx.task_store.engine, key) for key in ids
    ):
        raise HTTPException(400, "Expected 1–50 Thread IDs.")
    if "query" in body:
        query = body["query"]
        if not isinstance(query, str) or not query.strip():
            raise HTTPException(400, "Expected search text.")
        return {"ids": ctx.session_store.matching_thread_goals(actor["userId"], tuple(ids), query.strip())}
    filters = ThreadListFilter("", "all", preview=True, ids=tuple(ids))
    return _session_summary_page(ctx, actor, len(ids), None, True, {"project_id": None, "thread_filter": filters})


ARTIFACT_INDEX_DEFAULT_LIMIT = 200
ARTIFACT_INDEX_MAX_LIMIT = 1000


def artifact_index_limit(raw: str | None) -> int:
    if raw is None or not raw.strip():
        return ARTIFACT_INDEX_DEFAULT_LIMIT
    try:
        value = int(raw)
    except ValueError:
        raise HTTPException(400, "limit must be an integer.") from None
    if value < 1:
        raise HTTPException(400, "limit must be at least 1.")
    return min(value, ARTIFACT_INDEX_MAX_LIMIT)


@router.get("/artifacts")
def list_artifacts(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    requested_user = request.query_params.get("userId")
    if (
        requested_user
        and requested_user != actor["userId"]
    ):
        raise HTTPException(403, "Cannot list artifacts for another user.")
    workspace_path = request.query_params.get("workspacePath")
    limit = artifact_index_limit(request.query_params.get("limit"))
    return {
        "artifacts": ctx.session_store.list_artifact_summaries(
            owner_user_id=requested_user or actor["userId"], workspace_path=workspace_path, limit=limit,
        )
    }



@router.get("/workspace/brief", response_model=dict[str, Any])
def workspace_brief(request: Request, ctx: AppContextDep) -> dict[str, Any] | Response:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    agent, team, project, user_id = _workspace_scope(ctx, actor, request)
    if request.query_params.get("view") == "activity":
        payload = _workspace_activity(ctx, user_id, agent, team, project, request)
        response = JSONResponse(payload)
        etag = weak_etag(bytes(response.body))
        headers = {"ETag": etag.decode("ascii"), "Cache-Control": CACHE_CONTROL.decode("ascii")}
        if etag_matches(request_validator(request), etag):
            return Response(status_code=304, headers=headers)
        response.headers.update(headers)
        return response
    scope: WorkspaceScope = {
        "agent_id": agent["id"] if agent else None,
        "team_id": team["id"] if team else None,
        "project_id": project["id"] if project else None,
    }
    limit, before = _workspace_thread_page(request)
    sessions, position = ctx.session_store.list_session_summary_page(
        owner_user_id=user_id, limit=limit, before=before, **scope,
    )
    page = {
        "sessions": [session_brief_item(session) for session in ensure_sessions_managed_affinity(ctx, sessions)],
        "nextThreadCursor": encode_record_cursor(position) if position else None,
    }
    artifact_scope = ctx.session_store.list_artifact_summaries(owner_user_id=user_id, limit=12, **scope)
    running = ctx.registry.daemon_store.list_workspace_active_runs(
        user_id, computer_id=project.get("computerId") if project else None, include_node=True, **scope,
    )
    nodes = _workspace_nodes(ctx, agent, team, project, user_id, {run["nodeId"] for run in running})
    runs = {run["runId"] for run in running}
    active_runs = sorted(
        (run for node in nodes for run in node.get("activeRuns", []) if run["runId"] in runs),
        key=lambda run: run.get("startedAt") or "", reverse=True,
    )
    tasks = ctx.task_store.list_task_summaries(
        user_id=user_id, limit=10, project_id=scope["project_id"],
        assigned_agent_id=scope["agent_id"], assigned_team_id=scope["team_id"], statuses=ACTIVE_TASK_STATUSES,
    )
    task_count, active_task_count = ctx.task_store.workspace_task_counts(user_id, statuses=ACTIVE_TASK_STATUSES, **scope)
    session_count, active_session_count = ctx.session_store.workspace_thread_counts(user_id, **scope)
    return {
        "userId": user_id,
        **({"agentId": agent["id"]} if agent else {}),
        **({"teamId": team["id"]} if team else {}),
        **({"projectId": project["id"]} if project else {}),
        **page,
        "nodes": nodes,
        "activeRuns": active_runs,
        "tasks": [task_brief_item(task) for task in tasks],
        "artifacts": artifact_scope,
        "metrics": {
            "nodeCount": len(nodes),
            "activeRunCount": len(active_runs),
            "sessionCount": session_count,
            "activeSessionCount": active_session_count,
            "taskCount": task_count,
            "activeTaskCount": active_task_count,
            "artifactCount": ctx.session_store.workspace_artifact_count(user_id, **scope),
        },
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }


def _workspace_thread_page(request: Request) -> tuple[int, tuple[datetime, str] | None]:
    raw_limit = request.query_params.get("threadLimit", "20")
    cursor = request.query_params.get("threadCursor")
    try:
        limit = min(max(1, int(raw_limit)), 100)
    except ValueError as error:
        raise HTTPException(400, "threadLimit must be an integer.") from error
    return limit, decode_record_cursor(cursor) if cursor else None


def _workspace_activity(
    ctx: AppContext, user_id: str,
    agent: dict[str, Any] | None, team: dict[str, Any] | None, project: dict[str, Any] | None,
    request: Request,
) -> dict[str, Any]:
    agent_id = agent["id"] if agent else None
    team_id = team["id"] if team else None
    project_id = project["id"] if project else None
    limit, before = _workspace_thread_page(request)
    preview = request.query_params.get("relayPreview") == "1"
    sessions, next_position = ctx.session_store.list_workspace_threads(
        owner_user_id=user_id, project_id=project_id, team_id=team_id, agent_id=agent_id,
        limit=limit, before=before, preview=preview,
    )
    if preview:
        _mark_goal_previews(sessions)
    page: dict[str, Any] = {"sessions": sessions}
    if next_position or before or "threadLimit" in request.query_params:
        page["nextThreadCursor"] = encode_record_cursor(next_position) if next_position else None
    if before:
        return page
    runs = ctx.registry.daemon_store.list_workspace_active_runs(
        user_id, project_id=project_id, team_id=team_id, agent_id=agent_id,
        computer_id=project.get("computerId") if project else None,
    )
    tasks = ctx.task_store.list_task_summaries(
        user_id=user_id, limit=10, project_id=project_id, activity_view=True,
        assigned_agent_id=agent_id, assigned_team_id=team_id, statuses=ACTIVE_TASK_STATUSES,
    )
    return {
        **page,
        "activeRuns": runs,
        "tasks": [task_brief_item(task) for task in tasks],
    }


def _workspace_scope(
    ctx: AppContext, actor: Actor, request: Request
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None, str]:
    """The agent, team, or project a brief is scoped to, and whose work it reads."""
    requested_team_id = (request.query_params.get("teamId") or "").strip()
    requested_agent_id = (request.query_params.get("agentId") or "").strip()
    requested_project_id = (request.query_params.get("projectId") or "").strip()
    selectors = [requested_agent_id, requested_team_id, requested_project_id]
    if len([value for value in selectors if value]) > 1:
        raise HTTPException(
            400, "agentId, teamId, and projectId are mutually exclusive."
        )
    team = ctx.team_store.get_team(requested_team_id) if requested_team_id else None
    if requested_team_id and (not team or team.get("deletedAt")):
        raise HTTPException(404, "Team not found.")
    if (
        team
        and team.get("ownerUserId") != actor["userId"]
    ):
        raise HTTPException(403, "Cannot read another user's team workspace.")

    project = owned_workspace_project(ctx, actor, requested_project_id) if requested_project_id else None

    agent = agent_for_workspace(ctx, actor, requested_agent_id)
    user_id = _workspace_owner_user_id(
        actor, request, project=project, team=team, agent=agent
    )
    if not user_id:
        raise HTTPException(404, "Agent owner not found.")
    return agent, team, project, user_id


def _workspace_owner_user_id(
    actor: Actor,
    request: Request,
    *,
    project: dict[str, Any] | None,
    team: dict[str, Any] | None,
    agent: dict[str, Any] | None,
) -> str | None:
    if project:
        return project.get("ownerUserId")
    if team:
        return team.get("ownerUserId")
    if agent:
        return agent_supervisor_user_id(agent)
    return user_for_workspace_brief(actor, request.query_params.get("userId"))


def _workspace_nodes(
    ctx: AppContext,
    agent: dict[str, Any] | None,
    team: dict[str, Any] | None,
    project: dict[str, Any] | None,
    user_id: str,
    active_node_ids: set[str],
) -> list[dict[str, Any]]:
    if project:
        return ctx.registry.monitor_nodes_for_computers({project["computerId"]})
    if not agent and not team:
        return ctx.registry.monitor_nodes_for_user(user_id)
    agents = {agent["id"]} if agent else set((team or {}).get("memberAgentIds", []))
    placements = ctx.agent_placement_store.list_placements(agent_ids=agents)
    computers = {placement["computerId"] for placement in placements if placement.get("computerId")}
    legacy_ids = {placement["daemonNodeId"] for placement in placements if not placement.get("computerId")}
    return ctx.registry.monitor_nodes_for_computers(computers, legacy_node_ids=legacy_ids | active_node_ids)


@router.get("/threads/{thread_id}/deliberations/{round_id}/export")
def download_discussion(
    thread_id: str, round_id: str, request: Request, ctx: AppContextDep, ballot: int | None = None,
) -> Response:
    store = ctx.session_store
    header = get_session_header_for_actor(store, thread_id, request_actor(request, ctx.auth_store))
    plan = next((item for item in header.get("collaborationRounds", [])
                 if item["roundId"] == round_id and item.get("deliberation")), None)
    if not plan:
        raise HTTPException(404, "Discussion not found.")
    if header.get("activeRoundId") == round_id and header["status"] == "running":
        raise HTTPException(409, "Discussion still running.")
    session = store.get_session_with_events(
        thread_id, ("user.message", "collaboration.round.started", "agent.completed"), include_event_boundary=True,
    )
    report = export_discussion(session, plan)
    rounds = report["rounds"]
    if ballot is not None:
        if not 1 <= ballot <= len(rounds):
            raise HTTPException(404, "Discussion round not found.")
        report["rounds"] = [rounds[ballot - 1]]
    suffix = f"round-{ballot}" if ballot else "all"
    return Response(
        json.dumps(report, ensure_ascii=False, indent=2), media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="discussion-{round_id}-{suffix}.json"',
                 "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )
