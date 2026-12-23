"""Connection-backed issue imports keep provider credentials owner-scoped."""

import httpx
import pytest
from relay.tasks.github import issues as github_issues

from test_connections import _connect
from test_connections import configuration as configuration
from test_github_issue_import import ALICE
from test_github_issue_import import context as context
from test_github_issue_import import github as github


@pytest.fixture(autouse=True)
def chat_configuration(monkeypatch):
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat-service-token")


@pytest.mark.parametrize("failure", ["other_owner", "disconnected", "reconnect", "wrong_provider", "no_actions", "missing"])
def test_connection_access_is_checked_before_any_github_read(context, github, failure):
    app, client, _project = context
    connection = _connect(client)
    service = app.state.context.connections
    if failure == "other_owner":
        client.cookies.clear()
        client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    elif failure == "disconnected":
        client.delete(f"/api/v1/connections/{connection['id']}")
    elif failure in {"reconnect", "wrong_provider", "no_actions"}:
        record = service.store.get(ALICE, connection["id"])
        patch = {"status": "reconnect_required"} if failure == "reconnect" else (
            {"actions": []} if failure == "no_actions" else {"provider": "other"}
        )
        service.store.save(ALICE, {**record, **patch}, record["sealedSecret"])
    response = client.put(f"/api/v1/projects/{_project['id']}/github-issue-sync", json={
        "repository": "octo/hello", "connectionId": "missing" if failure == "missing" else connection["id"],
    })
    assert response.status_code in (403, 404, 409), response.text
    assert github.requests == []


@pytest.mark.parametrize("connection_id", [12, [], {}, "", " "])
def test_invalid_connection_ids_never_fall_back_to_anonymous(context, github, connection_id):
    _app, client, _project = context
    response = client.put(f"/api/v1/projects/{_project['id']}/github-issue-sync", json={
        "repository": "octo/hello", "connectionId": connection_id,
    })
    assert response.status_code == 400
    assert github.requests == []


@pytest.mark.parametrize("status", [401, 403, 404, 302])
def test_github_denial_or_redirect_never_reads_issues(context, github, monkeypatch, status):
    _app, client, _project = context
    connection = _connect(client)
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(status, json={}, headers={"Location": "https://elsewhere.example/"})

    monkeypatch.setattr(github_issues, "transport", httpx.MockTransport(handler))
    response = client.put(f"/api/v1/projects/{_project['id']}/github-issue-sync", json={
        "repository": "octo/hello", "connectionId": connection["id"],
    })
    assert response.status_code == {401: 403, 403: 403, 404: 404, 302: 409}[status]
    assert len(requests) == 1
    assert requests[0].url.host == "api.github.com"
    assert requests[0].url.path == "/repos/octo/hello"


def test_expired_connection_refreshes_before_private_import(context, github):
    app, client, _project = context
    connection = _connect(client)
    service = app.state.context.connections
    record = service.store.get(ALICE, connection["id"])
    service.store.save(ALICE, record, service._seal({
        "access_token": "expired-secret", "refresh_token": "refresh-secret", "expiresAt": 0,
    }))
    github.visibility = "private"
    response = client.put(f"/api/v1/projects/{_project['id']}/github-issue-sync", json={
        "repository": "octo/hello", "connectionId": connection["id"],
    })
    assert response.status_code == 200, response.text
    app.state.issue_sync.tick()
    assert all(request.headers["authorization"] == "Bearer secret-token" for request in github.requests)
    task, = app.state.task_store.find_tasks_by_external_refs(["github:id:77#1"])
    assert service.store.grants(ALICE, "task", task["id"]) == []


@pytest.mark.parametrize("with_admin_cookie", [False, True])
def test_chat_actor_cannot_borrow_user_connections(context, github, with_admin_cookie):
    _app, client, _project = context
    connection = _connect(client)
    client.cookies.clear()
    if with_admin_cookie:
        login = client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
        assert login.status_code == 200
    response = client.put(f"/api/v1/projects/{_project['id']}/github-issue-sync", headers={
        "Authorization": "Bearer chat-service-token", "x-relay-user-id": ALICE,
    }, json={"repository": "octo/hello", "connectionId": connection["id"]})
    assert response.status_code == (403 if with_admin_cookie else 401), response.text
    assert github.requests == []
