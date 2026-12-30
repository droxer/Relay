"""Single-request create-and-start task endpoint (POST /api/v1/tasks/runs)."""

import pytest
from fastapi.testclient import TestClient
from relay.app import create_app

from test_project_routes import _agent, _bootstrap, _login_alice, _register_computer


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice", "machine-a")
    app.state.registry.update_status(
        node["id"],
        {"capabilities": [*node["capabilities"], "task-workspaces"]},
    )
    agent = _agent(client, app, node, "Builder", "codex")
    _login_alice(client)
    project_resp = client.post(
        "/api/v1/projects",
        json={
            "name": "Quick start project",
            "daemonNodeId": node["id"],
            "leadAgentId": agent["id"],
            "members": [
                {
                    "agentId": agent["id"],
                    "role": "implementer",
                    "responsibilities": "Deliver work",
                }
            ],
        },
    )
    assert project_resp.status_code == 201, project_resp.text
    return app, client, node, agent, project_resp.json()["project"]


def test_create_and_start_task_dispatches_in_one_request(setup):
    app, client, node, agent, project = setup
    response = client.post(
        "/api/v1/tasks/runs",
        json={
            "title": "Single round-trip start",
            "projectId": project["id"],
            "assignedAgentId": agent["id"],
        },
    )
    assert response.status_code == 202, response.text
    body = response.json()
    assert body["task"]["title"] == "Single round-trip start"
    assert body["dispatch"]["state"] == "started"
    assert body["session"]["id"]
    commands = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert len(commands) == 1
    assert commands[0]["sessionId"] == body["session"]["id"]


def test_create_and_start_task_returns_created_task_when_start_rejected(setup):
    app, client, _node, _agent, _project = setup
    # Creating an unassigned intake task succeeds, while starting it is refused.
    response = client.post(
        "/api/v1/tasks/runs",
        json={"title": "Unassigned intake"},
    )
    assert response.status_code == 202, response.text
    body = response.json()
    assert body["task"]["id"]
    assert body["task"]["title"] == "Unassigned intake"
    assert body["dispatch"]["state"] == "rejected"
    assert app.state.task_store.get_task(body["task"]["id"]) is not None


def test_create_and_start_task_rejects_missing_title_without_creating(setup):
    app, client, _node, _agent, _project = setup
    response = client.post("/api/v1/tasks/runs", json={"title": "   "})
    assert response.status_code == 400
    assert app.state.task_store.list_tasks() == []
