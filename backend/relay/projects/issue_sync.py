"""Poll project repositories and close only Issues linked by this opt-in."""

import asyncio
from collections.abc import Callable
from datetime import UTC, datetime
from functools import partial
from typing import Any

from loguru import logger

from ..core.connections import ConnectionError
from ..core.timestamps import parse_iso
from ..persistence.project.issue_sync import IssueSyncStore
from ..persistence.task.rules import TaskAlreadyImportedError
from ..security.actor import Actor
from ..tasks.github_import import ImportDestination, ImportRequest, create_issue_task, imported_tasks, issue_ref
from ..tasks.github_issues import GitHubError, GitHubIssueClient, Repository, parse_repository
from ..tasks.requests import TaskRequestReader
from .access import ProjectAccessError, project_for_owner


def repository_id(client: GitHubIssueClient, repo: Repository) -> int:
    value = client.require_repository(repo).get("id")
    if type(value) is not int or value <= 0:
        raise GitHubError(502, "github_unexpected_response")
    return value


class IssueSyncWorker:
    interval_seconds = 15

    def __init__(
        self, ctx: Any, reader: TaskRequestReader, session_fields: Callable[[dict[str, Any]], dict[str, Any]],
    ):
        self.ctx = ctx
        self.store = IssueSyncStore(ctx.task_store.engine)
        self.reader = reader
        self.session_fields = session_fields
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def tick(self) -> None:
        for project in self.store.due_projects():
            if self._stop.is_set():
                return
            row = self.store.claim(project)
            if not row:
                continue
            try:
                self._sync(row)
            except (GitHubError, ConnectionError) as error:
                status = "retrying" if error.status >= 500 or error.status == 429 else "paused"
                self.store.finish(row["lease"], status=status, error=error.code)
            except ProjectAccessError:
                self.store.finish(row["lease"], status="paused", error="project_disabled")
            except Exception:  # noqa: BLE001 - isolate each project and retry its uncommitted page
                logger.exception("GitHub Issue sync failed", project_id=project)
                self.store.finish(row["lease"], status="retrying", error="github_unavailable")

    def _project(self, row: dict[str, Any]) -> dict[str, Any]:
        project = project_for_owner(
            self.ctx.project_store, row["project_id"], row["owner_id"], require_enabled=True,
        )
        if not project:
            raise ProjectAccessError(404, "project_not_found")
        return project

    def _sync(self, row: dict[str, Any]) -> None:
        owner, project, lease = row["owner_id"], row["project_id"], row["lease"]
        destination = ImportDestination(owner_user_id=owner, project=self._project(row))
        repo = parse_repository(row["repository"])
        if self.ctx.connections is None:
            raise ConnectionError("connections_not_configured", 503)
        token = self.ctx.connections.github_import_token(owner, row["connection_id"])
        with GitHubIssueClient(token=token) as client:
            if repository_id(client, repo) != row["repository_id"]:
                raise GitHubError(409, "github_repository_moved")
            # Keep the lower bound fixed through pagination. Replay from the
            # start of the scan so updates during a scan are seen next time.
            started = row["scan_started"] or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            page = row["page"]
            for _ in range(5):
                current = self.store.read(project)
                if not current or current["lease"] != lease:
                    return
                self._project(row)
                listing = client.list_issues(repo, page=page, since=row["last_sync"])
                if self.ctx.connections.github_import_token(owner, row["connection_id"]) != token:
                    raise GitHubError(503, "github_unavailable")
                self._import(row, repo, destination, listing.issues)
                if not listing.has_more:
                    # Closing Issues before the last page would shift the remaining offsets.
                    self._close_completed(row, client, repo, token)
                    self.store.finish(lease, page=1, scan_started=None, last_sync=started)
                    return
                page += 1
            self.store.finish(lease, page=page, scan_started=started)

    def _close_completed(self, row: dict[str, Any], client: GitHubIssueClient, repo: Repository, token: str) -> None:
        project, lease = row["project_id"], row["lease"]
        for number in self.store.pending(project, lease):
            issue = client.get_issue(repo, number)
            if issue["isPullRequest"] or issue["number"] != number:
                raise GitHubError(409, "github_repository_moved")
            if issue["state"] == "open":
                self._project(row)
                if number not in self.store.pending(project, lease):
                    continue
                if self.ctx.connections.github_import_token(row["owner_id"], row["connection_id"]) != token:
                    raise GitHubError(503, "github_unavailable")
                client.close_issue(repo, number)
            self.store.acknowledge(project, lease, number)

    def _import(
        self, row: dict[str, Any], repo: Repository, destination: ImportDestination, issues: list[dict[str, Any]],
    ) -> None:
        # GitHub's since filters updates, including edits to old Issues.
        since = parse_iso(row["last_sync"])
        candidates = [
            item for item in issues if item["state"] == "open" and not item["isPullRequest"]
            and (not since or (parse_iso(item["createdAt"]) or since) >= since)
        ]
        numbers = [item["number"] for item in candidates]
        if not numbers:
            return
        existing = imported_tasks(self.ctx.task_store, [issue_ref(repo, n) for n in numbers], destination)
        request = ImportRequest(repo, numbers, destination, self.reader, self.session_fields)
        actor: Actor = {"userId": row["owner_id"], "isAdmin": False}
        for issue in candidates:
            number = issue["number"]
            if issue_ref(repo, number) in existing:
                continue
            self._project(row)
            try:
                self.store.bind(
                    row["project_id"], row["lease"], number,
                    partial(create_issue_task, self.ctx, actor, request, issue),
                )
            except TaskAlreadyImportedError:
                # A concurrent manual import won. It never acquires a write-back link.
                continue

    def start(self) -> None:
        if not self._task or self._task.done():
            self._stop.clear()
            self._task = asyncio.create_task(self._run(), name="relay-github-issue-sync")

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(self.tick)
            except Exception:  # noqa: BLE001 - retry unavailable storage next tick
                logger.exception("GitHub Issue sync tick failed")
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        if self._task:
            self._stop.set()
            await self._task
            self._task = None
