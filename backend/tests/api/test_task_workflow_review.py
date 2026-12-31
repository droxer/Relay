"""A Task owner can compare the applied proposal with the live Workflow."""
from fastapi.testclient import TestClient
import pytest

import test_manager_workflow_proposals as proposals
from test_daemon_api import _login_admin

setup_env = proposals.setup_env
managed_env = proposals.managed_env
plan = proposals.plan


@pytest.fixture
def applied(managed_env, plan):
    _, client, *_ = managed_env
    url, body = proposals.stage(managed_env, plan)
    first, second = client.post(url, json=body).json()["tasks"]
    return f"/api/v1/tasks/{first['id']}", f"/api/v1/tasks/{second['id']}"


def test_workflow_review_uses_confirmed_event_not_previous_edit(managed_env, plan, applied):
    app, client, node, *_ = managed_env
    wf = plan[0]
    task = applied[1]
    route = task + "/workflow-review"
    edit = f"/api/v1/workflows/{wf['id']}"
    before = client.get(task).json()
    original = client.get(route)
    assert original.status_code == 200, original.text
    assert original.headers["cache-control"] == "no-store"
    assert original.json()["reviewed"] == original.json()["current"]
    assert not original.json()["canConfirm"]
    match = {"If-None-Match": original.headers["etag"]}
    assert client.get(route, headers=match).status_code == 304
    assert client.patch(edit, json={
        "name": "Second draft", "workflowSteps": [dict(wf["workflowSteps"][0], requiresApproval=False)],
    }).status_code == 200
    second = client.get(route).json()["current"]
    updated = client.patch(edit, json={"workflowSteps": [
        dict(second["workflowSteps"][0], instructions="Ship callback"),
    ]}).json()["workflow"]
    assert client.patch(task, json={
        "assignedWorkflowId": wf["id"], "reviewedWorkflowVersion": second["version"],
    }).status_code == 409
    response = client.get(route + "?version=2", headers=match)
    assert response.status_code == 200, response.text
    fields = ("id", "name", "version", "workflowSteps")
    assert response.json() == {
        "taskId": before["id"], "canConfirm": True,
        "reviewed": {key: wf[key] for key in fields},
        "current": {key: updated[key] for key in fields},
    }
    assert client.get(task).json() == before
    assert client.patch(task, json={
        "assignedWorkflowId": wf["id"], "reviewedWorkflowVersion": updated["version"],
    }).status_code == 200
    confirmed = client.get(route).json()
    assert confirmed["reviewed"] == confirmed["current"] == response.json()["current"]
    assert not confirmed["canConfirm"]
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


def test_workflow_review_requires_owner_and_available_assignment(managed_env, plan, applied):
    app, client, *_ = managed_env
    ordinary, reviewed = (path + "/workflow-review" for path in applied)
    other = TestClient(app)
    assert other.get(reviewed).status_code == 401
    _login_admin(other)
    assert other.get(reviewed).status_code == 403
    assert client.get(ordinary).status_code == 409
    assert client.patch(f"/api/v1/workflows/{plan[0]['id']}", json={"enabled": False}).status_code == 200
    response = client.get(reviewed)
    assert response.status_code == 409 and "workflowSteps" not in response.text


def test_workflow_review_refuses_missing_or_unrelated_history(managed_env, applied, monkeypatch):
    app, client, *_ = managed_env
    store = app.state.team_store.workflow_store
    read = store.get_workflow_version
    for field in ("ownerUserId", "projectId", "id", None):
        def mismatch(identity, version, field=field):
            return {**read(identity, version), field: "other"} if field else None

        monkeypatch.setattr(store, "get_workflow_version", mismatch)
        response = client.get(applied[1] + "/workflow-review")
        assert response.status_code == 409
        assert response.json() == {"detail": "task_workflow_review_unavailable"}
