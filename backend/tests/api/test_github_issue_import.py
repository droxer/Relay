"""Importing a GitHub repository's issues as tasks."""

from __future__ import annotations


import httpx
import pytest
from fastapi.testclient import TestClient
from relay.app import create_app
from relay.tasks.github import issues as github_issues

from test_project_routes import _agent, _bootstrap, _login_alice, _register_computer
from user_ids import user_id

ALICE = user_id("alice")


def _issue(number: int, **fields) -> dict:
    return {
        "number": number,
        "title": f"Issue {number}",
        "body": f"Body of {number}",
        "html_url": f"javascript:alert({number})",
        "state": "open",
        "labels": [{"name": "bug"}, {"name": "a,b"}],
        "user": {"login": "octocat"},
        "comments": 2,
        "created_at": "2026-11-01T10:00:00Z",
        "updated_at": "2026-11-02T10:00:00Z",
        **fields,
    }


class FakeGitHub:
    """An ``api.github.com`` stand-in that records what it was asked."""

    def __init__(self, issues: list[dict]):
        self.issues = {issue["number"]: issue for issue in issues}
        self.requests: list[httpx.Request] = []
        self.status: int | None = None
        self.visibility = "public"

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        assert request.url.host == "api.github.com"
        parts = request.url.path.strip("/").split("/")
        if [part.lower() for part in parts[:3]] != ["repos", "octo", "hello"]:
            return httpx.Response(404, json={"message": "Not Found"})
        if len(parts) == 3:
            return httpx.Response(200, json={"id": 77, "private": self.visibility == "private", "visibility": self.visibility})
        if self.status:
            return httpx.Response(self.status, json={}, headers={"x-ratelimit-remaining": "0"})
        if len(parts) == 4:
            return httpx.Response(200, json=list(self.issues.values()), headers={"link": '<x>; rel="next"'})
        issue = self.issues.get(int(parts[4]))
        return httpx.Response(200, json=issue) if issue else httpx.Response(404, json={})


@pytest.fixture
def github(monkeypatch):
    fake = FakeGitHub([_issue(1), _issue(2), _issue(3, pull_request={"url": "x"})])
    monkeypatch.setattr(github_issues, "transport", httpx.MockTransport(fake.handler))
    return fake


@pytest.fixture
def context(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_github", "github-computer")
    lead = _agent(client, app, node, "Lead", "codex")
    _login_alice(client)
    created = client.post("/api/v1/projects", json={
        "name": "Hello", "daemonNodeId": node["id"], "leadAgentId": lead["id"],
        "members": [dict(agentId=lead["id"], role="implementer", responsibilities="Deliver", enabled=True)],
    })
    assert created.status_code == 201, created.text
    return app, client, created.json()["project"]


def test_post_tasks_cannot_forge_an_external_source(context):
    _app, client, _project = context
    task = client.post("/api/v1/tasks", json={
        "title": "Forged", "externalSource": {"ref": "github:octo/hello#1"},
    }).json()
    assert "externalSource" not in task


@pytest.mark.parametrize("route", ["issues", "import"])
def test_manual_issue_routes_removed(context, route):
    _, client, _ = context
    assert client.post(f"/api/v1/tasks/github/{route}", json={}).status_code in (404, 405)
