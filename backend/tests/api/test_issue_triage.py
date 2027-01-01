"""An issue outside a project is intake: it can be written but never run."""

from __future__ import annotations

from automation_helpers import WEEKLY_TRIGGERS

import asyncio

import pytest
from fastapi.testclient import TestClient
from relay.app import create_app

from test_project_routes import _agent, _bootstrap, _login_alice, _register_computer
from user_ids import user_id

ALICE = user_id("alice")


@pytest.fixture
def triage_context(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_triage", "triage-computer")
    lead = _agent(client, app, node, "Lead", "codex")
    _login_alice(client)
    created = client.post("/api/v1/projects", json={
        "name": "Triage target", "daemonNodeId": node["id"], "leadAgentId": lead["id"],
        "members": [dict(agentId=lead["id"], role="implementer", responsibilities="Deliver", enabled=True)],
    })
    assert created.status_code == 201, created.text
    return app, client, node, created.json()["project"], lead


def _issue(client, **fields) -> dict:
    response = client.post("/api/v1/tasks", json={"title": "Loose end", **fields})
    assert response.status_code == 201, response.text
    return response.json()


def test_projectless_issue_is_created_as_backlog_intake(triage_context):
    _app, client, _node, _project, _lead = triage_context
    issue = _issue(client, priority="high")
    assert issue["status"] == "backlog"
    assert not issue.get("projectId")


@pytest.mark.parametrize("fields, status_code, detail", [
    ({"status": "assigned"}, 400, "New tasks must enter Backlog."),
    ({"assignedAgentId": "__lead__"}, 409, "issue_needs_project"),
    ({"createSession": True}, 409, "issue_needs_project"),
])
def test_projectless_issue_cannot_be_created_runnable(triage_context, fields, status_code, detail):
    _app, client, _node, _project, lead = triage_context
    body = {key: (lead["id"] if value == "__lead__" else value) for key, value in fields.items()}
    response = client.post("/api/v1/tasks", json={"title": "Runnable", **body})
    assert response.status_code == status_code, response.text
    assert response.json()["detail"] == detail


@pytest.mark.parametrize("request_kind", ["patch-agent", "patch-ready", "put-assignment", "pickup", "run"])
def test_projectless_issue_cannot_be_assigned_or_started(triage_context, request_kind):
    app, client, node, _project, lead = triage_context
    issue = _issue(client)
    method, path, body = {
        "patch-agent": ("PATCH", f"/api/v1/tasks/{issue['id']}", {"assignedAgentId": lead["id"]}),
        "patch-ready": ("PATCH", f"/api/v1/tasks/{issue['id']}", {"status": "assigned"}),
        "put-assignment": ("PUT", f"/api/v1/tasks/{issue['id']}/assignment", {"agentId": lead["id"]}),
        "pickup": ("POST", f"/api/v1/tasks/{issue['id']}/pickups", {"agentId": lead["id"]}),
        "run": ("POST", f"/api/v1/tasks/{issue['id']}/runs", {}),
    }[request_kind]
    response = client.request(method, path, json=body)
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "issue_needs_project"
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


def _legacy_ready(app, lead) -> dict:
    return app.state.task_store.create_task({
        "title": "Legacy ready", "ownerUserId": ALICE, "assigneeUserId": ALICE,
        "assignedAgent": "codex", "assignedAgentId": lead["id"], "status": "assigned",
    })


def test_legacy_ready_projectless_issue_is_held_by_the_scheduler(triage_context):
    app, _client, node, _project, lead = triage_context
    legacy = _legacy_ready(app, lead)
    tick = asyncio.run(app.state.task_scheduler.tick())
    assert tick.dispatched == 0
    assert app.state.task_store.get_task(legacy["id"])["status"] == "assigned"
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


def test_triage_moves_an_issue_into_a_project_and_it_can_then_run(triage_context):
    app, client, node, project, lead = triage_context
    issue = _issue(client)
    moved = client.patch(f"/api/v1/tasks/{issue['id']}", json={"projectId": project["id"]})
    assert moved.status_code == 200, moved.text
    assert moved.json()["projectId"] == project["id"]
    assert app.state.task_store.get_task(issue["id"])["projectId"] == project["id"]
    events = client.get(f"/api/v1/tasks/{issue['id']}/events").json()["events"]
    assert any(event["type"] == "task.project_set" for event in events)

    assigned = client.patch(f"/api/v1/tasks/{issue['id']}", json={"assignedAgentId": lead["id"], "status": "assigned"})
    assert assigned.status_code == 200, assigned.text
    started = client.post(f"/api/v1/tasks/{issue['id']}/runs", json={})
    assert started.status_code == 202, started.text
    assert started.json()["dispatch"]["state"] == "started", started.text
    commands = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert commands[0]["workspaceSubpath"] == project["workspaceSubpath"]


def test_legacy_ready_issue_moves_and_then_dispatches(triage_context):
    app, client, _node, project, lead = triage_context
    legacy = _legacy_ready(app, lead)
    moved = client.patch(f"/api/v1/tasks/{legacy['id']}", json={"projectId": project["id"]})
    assert moved.status_code == 200, moved.text
    tick = asyncio.run(app.state.task_scheduler.tick())
    assert tick.dispatched == 1


def test_project_move_refusals(triage_context):
    app, client, _node, project, _lead = triage_context
    in_project = _issue(client, projectId=project["id"])
    response = client.patch(f"/api/v1/tasks/{in_project['id']}", json={"projectId": project["id"]})
    assert (response.status_code, response.json()["detail"]) == (409, "task_already_in_project")

    loose = _issue(client)
    response = client.patch(f"/api/v1/tasks/{loose['id']}", json={"projectId": "project_missing"})
    assert response.status_code == 404, response.text

    response = client.patch(f"/api/v1/tasks/{loose['id']}", json={"projectId": ""})
    assert response.status_code == 400, response.text

    done = _issue(client)
    app.state.task_store.update_task(done["id"], {"status": "review"})
    response = client.patch(f"/api/v1/tasks/{done['id']}", json={"projectId": project["id"]})
    assert (response.status_code, response.json()["detail"]) == (409, "task_already_started")
    assert not app.state.task_store.get_task(done["id"]).get("projectId")


def test_new_projectless_routines_require_a_computer(triage_context):
    _app, client, _node, _project, lead = triage_context
    created = client.post("/api/v1/tasks", json={
        "title": "Nightly", "isRoutine": True, "routineState": "active",
        "routineTriggers": WEEKLY_TRIGGERS, "assignedAgentId": lead["id"],
    })
    assert created.status_code == 409, created.text
    assert created.json()["detail"] == "task_workspace_required"


def test_intake_cannot_spoof_a_routine_run_in_create(triage_context):
    _app, client, _node, _project, lead = triage_context
    response = client.post("/api/v1/tasks", json={
        "title": "Spoofed occurrence", "sourceRoutineId": "routine_any",
        "assignedAgentId": lead["id"],
    })
    assert (response.status_code, response.json()["detail"]) == (409, "issue_needs_project")


def test_clearing_legacy_intake_assignment_returns_it_to_backlog(triage_context):
    app, client, _node, _project, lead = triage_context
    issue = _legacy_ready(app, lead)
    response = client.patch(f"/api/v1/tasks/{issue['id']}", json={"assignedAgentId": None})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "backlog"
    assert not response.json().get("assignedAgentId")


def test_intake_cannot_move_to_another_users_project(triage_context):
    app, client, _node, project, _lead = triage_context
    other = app.state.project_store.create_project(user_id("bob"), {
        "name": "Private", "computerId": project["computerId"],
        "botAgentId": project["botAgentId"], "members": project["members"],
    })
    issue = _issue(client)
    response = client.patch(f"/api/v1/tasks/{issue['id']}", json={"projectId": other["id"]})
    assert response.status_code == 403, response.text
    assert not app.state.task_store.get_task(issue["id"]).get("projectId")


def test_computer_task_can_be_assigned_and_scope_survives_reads(triage_context):
    from relay.core.computer_identity import computer_id
    app, client, node, _project, lead = triage_context
    node = app.state.registry.register({**node, "sandboxId": node["id"], "protocolVersion": 1, "token": f"token_{node['id']}", "supportedAgents": ["codex", "claude"], "capabilities": [*node["capabilities"], "task-workspaces"]})
    identity = computer_id(node)
    task = _issue(client, computerId=identity, assignedAgentId=lead["id"])
    assert task["computerId"] == identity
    assert app.state.task_store.get_task(task["id"])["computerId"] == identity
    listed = client.get("/api/v1/tasks?view=summary").json()["tasks"]
    assert next(item for item in listed if item["id"] == task["id"])["computerId"] == identity
    started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
    assert started.status_code in (200, 202), started.text
    assert started.json()["dispatch"]["state"] in ("started", "queued")


@pytest.mark.parametrize("identity", ["node:missing", "device:another-user:private"])
def test_task_cannot_claim_another_computer(triage_context, identity):
    _app, client, _node, _project, _lead = triage_context
    response = client.post("/api/v1/tasks", json={"title": "Wrong computer", "computerId": identity})
    assert response.status_code == 403, response.text


def test_task_has_exactly_one_workspace_scope(triage_context):
    from relay.core.computer_identity import computer_id
    _app, client, node, project, _lead = triage_context
    response = client.post("/api/v1/tasks", json={"title": "Ambiguous", "computerId": computer_id(node), "projectId": project["id"]})
    assert response.status_code == 400, response.text


def test_legacy_intake_can_choose_a_computer_once(triage_context):
    from relay.core.computer_identity import computer_id
    _app, client, node, _project, lead = triage_context
    task = _issue(client)
    identity = computer_id(node)
    placed = client.patch(f"/api/v1/tasks/{task['id']}", json={"computerId": identity})
    assert placed.status_code == 200, placed.text
    assert placed.json()["computerId"] == identity
    assigned = client.patch(f"/api/v1/tasks/{task['id']}", json={"assignedAgentId": lead["id"]})
    assert assigned.status_code == 200, assigned.text
    moved = client.patch(f"/api/v1/tasks/{task['id']}", json={"computerId": "node:other"})
    assert moved.status_code == 409, moved.text


def test_computer_scope_refuses_an_agent_on_a_different_computer(triage_context):
    from relay.core.computer_identity import computer_id
    app, client, node, _project, _lead = triage_context
    other = _register_computer(app, "node_other_scope", "other-scope")
    client.cookies.clear()
    # Admin creates the other declared Agent, then Alice owns the Task.
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    other_agent = _agent(client, app, other, "Elsewhere", "codex")
    _login_alice(client)
    response = client.post("/api/v1/tasks", json={"title": "Wrong Agent", "computerId": computer_id(node), "assignedAgentId": other_agent["id"]})
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "task_assignment_off_computer"


def test_intake_cannot_be_converted_into_an_unscoped_automation(triage_context):
    _app, client, _node, _project, _lead = triage_context
    task = _issue(client)
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={
        "isRoutine": True, "routineTriggers": WEEKLY_TRIGGERS,
    })
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "task_workspace_required"


def test_computer_task_created_with_thread_uses_its_durable_workspace(triage_context):
    from relay.core.computer_identity import computer_id
    app, client, node, _project, lead = triage_context
    task = _issue(client, computerId=computer_id(node), assignedAgentId=lead["id"], createSession=True)
    session = app.state.session_store.get_session(task["linkedSessionIds"][0])
    assert session["workspacePath"] == node["workspacePath"]
    assert session["workspaceLayout"] == "task"
    assert session["workspaceSubpath"] == f"tasks/{task['id']}"
    assert session["computerId"] == computer_id(node)


def test_new_automation_keeps_its_explicit_computer(triage_context):
    from relay.core.computer_identity import computer_id
    _app, client, node, _project, lead = triage_context
    task = _issue(client, computerId=computer_id(node), assignedAgentId=lead["id"],
                  isRoutine=True, routineState="active", routineTriggers=WEEKLY_TRIGGERS)
    assert task["computerId"] == computer_id(node)


def test_old_daemon_cannot_receive_a_workspace_scoped_run(triage_context):
    app, client, node, project, lead = triage_context
    app.state.registry.register({
        **node, "sandboxId": node["id"], "token": f"token_{node['id']}",
        "protocolVersion": 1, "supportedAgents": ["codex"],
        "capabilities": [cap for cap in node["capabilities"] if cap != "workspace-scope"],
    })
    task = _issue(client, projectId=project["id"], assignedAgentId=lead["id"])
    started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
    assert started.status_code == 202, started.text
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []
    session = app.state.session_store.get_session(started.json()["session"]["id"])
    assert session["status"] == "failed"
    assert "workspace-scope" in str(session["events"])


@pytest.mark.parametrize("identity", [" ", {"id": "fake"}, ["fake"]])
def test_new_automation_requires_a_valid_computer_identity(triage_context, identity):
    _app, client, _node, _project, _lead = triage_context
    response = client.post("/api/v1/tasks", json={
        "title": "Invalid scope", "isRoutine": True, "computerId": identity,
        "routineTriggers": WEEKLY_TRIGGERS,
    })
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "task_workspace_required"


@pytest.mark.parametrize("tag", ["", "folder"])
def test_issue_folders_page_after_filtering(triage_context, tag):
    _app, client, _node, project, _lead = triage_context
    older = _issue(client, projectId=project["id"], tags=["folder"])
    for index in range(12):
        _issue(client, title=f"Task {index}", tags=["folder"])
    path = "/api/v1/tasks"
    params = {"view": "summary", "scope": "issues", "layout": "list"}
    first = client.get(path, params={**params, "folders": "{}", "tag": tag}).json()
    assert first["groupTotals"] == {"none": 12, project["id"]: 1}
    assert len(first["tasks"]) == 11
    assert older["id"] in {row["id"] for row in first["tasks"]}
    assert [row["title"] for row in first["tasks"] if not row.get("projectId")] == [
        f"Task {i}" for i in range(11, 1, -1)
    ]
    more = client.get(path, params={**params, "folders": '{"none":2}', "tag": tag}).json()
    assert len(more["tasks"]) == 13
