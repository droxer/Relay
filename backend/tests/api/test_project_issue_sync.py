"""Project Issue sync through real routes, Task events and a local HTTP transport."""

import json

import httpx
import pytest
from relay.persistence.project import issue_sync
from relay.tasks import github_issues

from test_connections import _connect
from test_connections import configuration as configuration
from test_github_issue_import import _issue
from test_github_issue_import import context as context


@pytest.fixture
def sync(context, monkeypatch):
    app, client, project = context
    path = f"/api/v1/projects/{project['id']}/github-issue-sync"
    payload = {"repository": "octo/hello", "connectionId": _connect(client)["id"]}
    remote = {"id": 77, "pages": [[_issue(1), _issue(2, pull_request={})], [_issue(3), _issue(4, state="closed")]],
              "writes": [], "status": 200, "reads": [], "requests": []}

    def handle(request):
        remote["requests"].append((request.method, request.url.path))
        assert request.url.host == "api.github.com"
        assert request.headers["authorization"] == "Bearer secret-token"
        if request.url.path == "/repos/octo/hello":
            return httpx.Response(200, json={"id": remote["id"], "private": True})
        if request.url.path.endswith("/issues"):
            remote["reads"].append(request.url.params)
            page = int(request.url.params["page"])
            headers = {"link": '<x>; rel="next"'} if page < len(remote["pages"]) else {}
            return httpx.Response(200, json=remote["pages"][page - 1], headers=headers)
        number = int(request.url.path.split("/")[-1])
        if request.method == "PATCH":
            assert json.loads(request.content) == {"state": "closed", "state_reason": "completed"}
            remote["writes"].append(number)
            return httpx.Response(remote["status"], json=_issue(number, state="closed"))
        state = "closed" if number in remote.get("closed", set()) else "open"
        return httpx.Response(200, json=_issue(number, state=state))

    monkeypatch.setattr(github_issues, "transport", httpx.MockTransport(handle))
    clock = iter(range(1000, 100000, 600))
    monkeypatch.setattr(issue_sync, "time", lambda: next(clock))
    return app, client, project, path, payload, remote


def _tasks(app):
    return {task["externalSource"]["number"]: task for task in app.state.task_store.find_tasks_by_external_refs(
        [f"github:octo/hello#{n}" for n in range(1, 10)]
    )}


def test_backfill_incremental_and_write_back(sync):
    app, client, project, path, payload, remote = sync
    assert client.get(path).json() == {"sync": None}
    assert client.post("/api/v1/tasks/github/import", json={
        **payload, "projectId": project["id"], "numbers": [1],
    }).status_code == 201
    result = client.put(path, json=payload)
    assert result.json() == {"sync": {**payload, "status": "active", "lastSyncAt": None, "error": None}}
    worker = app.state.issue_sync
    worker.tick()
    assert [page["page"] for page in remote["reads"]] == ["1", "2"]
    tasks = _tasks(app)
    assert set(tasks) == {1, 3}
    assert tasks[3]["status"] == "backlog" and tasks[3]["tags"] == ["bug"]
    stamp = client.get(path).json()["sync"]["lastSyncAt"]
    assert stamp
    remote["pages"] = [[_issue(3), _issue(5, created_at=stamp), _issue(4)]]
    app.state.task_store.update_task(tasks[1]["id"], {"status": "done"})
    app.state.task_store.update_task(tasks[3]["id"], {"status": "review"})
    worker.tick()
    assert remote["reads"][-1]["since"] == stamp
    assert set(_tasks(app)) == {1, 3, 5}
    assert remote["writes"] == []
    url = f"/api/v1/tasks/{tasks[3]['id']}"
    assert client.patch(url, json={"status": "done"}).status_code == 200
    remote["status"] = 503
    worker.tick()
    assert client.get(path).json()["sync"]["status"] == "retrying"
    assert _tasks(app)[3]["status"] == "done"
    remote["status"] = 200
    worker.tick()
    worker.tick()
    assert remote["writes"] == [3, 3]
    assert client.get(path).json()["sync"]["status"] == "active"
    assert client.delete(path).json() == {"sync": None}
    app.state.task_store.update_task(_tasks(app)[5]["id"], {"status": "done"})
    worker.tick()
    assert remote["writes"] == [3, 3]


def test_sync_authorization_and_pause(sync):
    app, client, _, path, payload, remote = sync
    assert client.put(path, json={**payload, "token": "rejected"}).status_code == 400
    assert client.put(path, json={**payload, "connectionId": "missing"}).status_code == 404
    assert client.put(path, json=payload).status_code == 200
    remote["id"] = 99
    app.state.issue_sync.tick()
    assert client.get(path).json()["sync"]["status"] == "paused"
    assert remote["reads"] == []
    assert client.put(path, json=payload).status_code == 409
    remote["id"] = 77
    assert client.put(path, json=payload).json()["sync"]["status"] == "active"
    client.delete(f"/api/v1/connections/{payload['connectionId']}")
    app.state.issue_sync.tick()
    assert client.get(path).json()["sync"]["status"] == "paused"
    assert remote["reads"] == []
    client.cookies.clear()
    assert client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"}).status_code == 200
    assert client.get(path).status_code == client.delete(path).status_code == client.put(path, json=payload).status_code == 403


def test_local_tasks_never_create_or_close_github_issues(sync):
    app, client, project, path, payload, remote = sync
    assert client.put(path, json=payload).status_code == 200
    app.state.issue_sync.tick()
    remote["writes"].clear()
    created = client.post("/api/v1/tasks", json={
        "title": "Local task", "projectId": project["id"],
    })
    assert created.status_code == 201, created.text
    task = created.json()
    assert not task.get("externalSource")
    app.state.issue_sync.tick()
    assert remote["writes"] == []
    assert all(method == "GET" for method, _ in remote["requests"])
    completed = client.patch(f"/api/v1/tasks/{task['id']}", json={"status": "done"})
    assert completed.status_code == 200, completed.text
    assert completed.json()["status"] == "done"
    app.state.issue_sync.tick()
    assert remote["writes"] == []
    assert all(method == "GET" for method, _ in remote["requests"])


def test_disabling_revokes_old_task_links_even_after_reconfiguration(sync):
    app, client, _, path, payload, remote = sync
    assert client.put(path, json=payload).status_code == 200
    worker = app.state.issue_sync
    worker.tick()
    old = _tasks(app)[1]
    assert client.delete(path).status_code == 200
    app.state.task_store.update_task(old["id"], {"status": "done"})
    remote["id"] = 92
    assert client.put(path, json=payload).status_code == 200
    worker.tick()
    assert remote["writes"] == []


def test_backfill_resumes_across_ticks(sync):
    app, client, _, path, payload, remote = sync
    remote["pages"] = [[_issue(n)] for n in range(1, 8)]
    assert client.put(path, json=payload).status_code == 200
    app.state.issue_sync.tick()
    assert client.get(path).json()["sync"]["lastSyncAt"] is None
    app.state.issue_sync.tick()
    assert client.get(path).json()["sync"]["lastSyncAt"]
    assert set(_tasks(app)) == set(range(1, 8))
    assert [page["page"] for page in remote["reads"]] == list("1234567")


def test_archive_stops_polling_and_writeback_but_allows_disabling(sync):
    app, client, project, path, payload, remote = sync
    assert client.put(path, json=payload).status_code == 200
    app.state.issue_sync.tick()
    app.state.task_store.update_task(_tasks(app)[1]["id"], {"status": "done"})
    archived = client.post(f"/api/v1/projects/{project['id']}/archive?expectedVersion={project['version']}")
    assert archived.status_code == 200, archived.text
    remote["reads"].clear()
    app.state.issue_sync.tick()
    assert not remote["reads"] and not remote["writes"]
    assert client.put(path, json=payload).status_code == 404
    assert client.delete(path).json() == {"sync": None}


def test_retry_observes_existing_close_without_second_patch(sync):
    app, client, _, path, payload, remote = sync
    assert client.put(path, json=payload).status_code == 200
    app.state.issue_sync.tick()
    app.state.task_store.update_task(_tasks(app)[1]["id"], {"status": "done"})
    remote["status"] = 502
    app.state.issue_sync.tick()
    remote["closed"] = {1}
    app.state.issue_sync.tick()
    assert client.get(path).json()["sync"]["status"] == "active"
    remote["closed"] = set()
    app.state.issue_sync.tick()
    assert remote["writes"] == [1]
