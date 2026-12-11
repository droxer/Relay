"""Editing the project of work that has not entered an execution workspace."""

import pytest

from relay.core.computer_identity import computer_id
from relay.persistence.events import relay_task_event

from test_issue_triage import _issue, triage_context as triage_context
from user_ids import user_id

def _target(app, project):
    return app.state.project_store.create_project(project["ownerUserId"], {
        "name": "New target", "computerId": project["computerId"],
        "leadAgentId": project["leadAgentId"], "members": project["members"],
    })


@pytest.mark.parametrize("scope", ["project", "computer", "intake"])
def test_edit_task_project_persists_new_scope_and_dispatches_there(triage_context, scope):
    app, client, node, project, lead = triage_context
    target = _target(app, project)
    original = {"projectId": project["id"]} if scope == "project" else (
        {"computerId": computer_id(node)} if scope == "computer" else {}
    )
    task = _issue(client, **original)
    app.state.task_store.create_task({"title": "Earlier target issue", "ownerUserId": project["ownerUserId"], "projectId": target["id"]})
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={"projectId": target["id"]})
    assert response.status_code == 200, response.text
    saved = client.get(f"/api/v1/tasks/{task['id']}").json()
    assert saved["projectId"] == target["id"]
    assert not saved.get("computerId")
    assert (saved["number"], saved["numberScope"]) == (2, f"project:{target['id']}")
    events = app.state.task_store.get_task(task["id"])["events"]
    assert any(event["type"] == "task.project_set" and event["projectId"] == target["id"] for event in events)
    assigned = client.patch(f"/api/v1/tasks/{task['id']}", json={"assignedAgentId": lead["id"]})
    assert assigned.status_code == 200, assigned.text
    started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
    assert started.status_code == 202, started.text
    commands = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    session = app.state.session_store.get_session(started.json()["session"]["id"])
    assert session["projectId"] == target["id"]
    assert commands[0]["workspaceSubpath"] == target["workspaceSubpath"]


@pytest.mark.parametrize("evidence", ["startedAt", "workspaceBinding", "linkedSessionIds", "executionOwner"])
def test_project_edit_refuses_execution_evidence(triage_context, evidence):
    app, client, _node, project, _lead = triage_context
    target = _target(app, project)
    task = _issue(client, projectId=project["id"])
    event_type, payload = {
        "startedAt": ("task.status", {"status": "running"}),
        "workspaceBinding": ("task.workspace_bound", {"binding": {"layout": "project", "computerId": project["computerId"], "subpath": "old"}}),
        "linkedSessionIds": ("task.session_linked", {"sessionId": "old-thread"}),
        "executionOwner": ("task.execution.claimed", {"requestId": "old-run", "revision": 1, "expectedRevision": 0, "expectedStatus": "backlog"}),
    }[evidence]
    app.state.task_store.append_event(task["id"], relay_task_event(event_type, task["id"], payload))
    if evidence == "startedAt":
        app.state.task_store.update_task(task["id"], {"status": "blocked"})
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={"projectId": target["id"]})
    assert response.status_code == 409, response.text
    assert app.state.task_store.get_task(task["id"])["projectId"] == project["id"]


@pytest.mark.parametrize("dependent", [False, True])
def test_project_edit_preserves_prerequisite_scope(triage_context, dependent):
    app, client, _node, project, _lead = triage_context
    target = _target(app, project)
    first = _issue(client, projectId=project["id"])
    second = _issue(client, projectId=project["id"])
    app.state.task_store.set_task_prerequisites(second["id"], [first["id"]])
    task = second if dependent else first
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={"projectId": target["id"]})
    assert response.status_code == 409, response.text
    assert app.state.task_store.get_task(task["id"])["projectId"] == project["id"]
    assert app.state.task_store.get_task(second["id"])["prerequisiteTaskIds"] == [first["id"]]


@pytest.mark.parametrize("reason", ["foreign", "disabled", "archived", "missing"])
def test_project_edit_checks_destination_access_and_state(triage_context, reason):
    app, client, _node, project, _lead = triage_context
    task = _issue(client, projectId=project["id"])
    target = _target(app, project)
    if reason == "foreign":
        target = app.state.project_store.create_project(user_id("bob"), {
            "name": "Private", "computerId": project["computerId"], "leadAgentId": None, "members": [],
        })
    elif reason == "disabled":
        app.state.project_store.update_project(target["id"],
            {"enabled": False},
            expected_version=target["version"])
    elif reason == "archived":
        app.state.project_store.archive_project(target["id"], expected_version=target["version"])
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={"projectId": "missing" if reason == "missing" else target["id"]})
    assert response.status_code in (403, 404, 409), response.text
    assert app.state.task_store.get_task(task["id"])["projectId"] == project["id"]


def test_project_edit_revalidates_assignment_and_allows_explicit_clear(triage_context):
    app, client, _node, project, lead = triage_context
    target = app.state.project_store.create_project(project["ownerUserId"], {
        "name": "Empty roster", "computerId": project["computerId"], "leadAgentId": None, "members": [],
    })
    task = _issue(client, projectId=project["id"], assignedAgentId=lead["id"])
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={"projectId": target["id"]})
    assert (response.status_code, response.json()["detail"]) == (400, "project_agent_not_member")
    assert app.state.task_store.get_task(task["id"])["projectId"] == project["id"]
    response = client.patch(f"/api/v1/tasks/{task['id']}", json={
        "projectId": target["id"], "assignedAgentId": None, "assignedTeamId": None, "assignedWorkflowId": None,
    })
    assert response.status_code == 200, response.text
    assert response.json()["projectId"] == target["id"]
    assert not response.json().get("assignedAgentId")
