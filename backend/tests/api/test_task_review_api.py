"""Authorized review reads and acceptance of the exact displayed revision."""

import pytest
from fastapi.testclient import TestClient

from relay.app import create_app
from relay.persistence.events import relay_event, relay_task_event
from test_unified_workflows import unified_world


@pytest.fixture
def review_app(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    assert client.post("/api/v1/auth/bootstrap", json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"}).status_code == 200
    assert client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"}).status_code == 200
    owner = app.state.auth_store.resolve_user_id("admin")
    task = app.state.task_store.create_task({"title": "Fix export", "ownerUserId": owner, "status": "review"})
    thread = app.state.session_store.create_session({"workspacePath": "/workspace", "taskGoal": "Fix export", "participants": ["human"], "ownerUserId": owner})
    app.state.task_store.link_session(task["id"], thread["id"])
    return app, client, task["id"], thread["id"]


def test_review_requires_authentication(review_app):
    app, _, task_id, _ = review_app
    assert TestClient(app).get(f"/api/v1/tasks/{task_id}/review").status_code == 401


def test_current_review_can_be_accepted(review_app):
    app, client, task_id, _ = review_app
    response = client.get(f"/api/v1/tasks/{task_id}/review")
    assert response.status_code == 200, response.text
    review = response.json()
    assert review["taskId"] == task_id
    assert review["canAccept"] is True
    response = client.patch(f"/api/v1/tasks/{task_id}", json={"status": "done", "reviewRevision": review["revision"]})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "done"
    assert any(event.get("reviewRevision") == review["revision"] for event in app.state.task_store.get_task(task_id)["events"])
    accepted_review = client.get(f"/api/v1/tasks/{task_id}/review").json()
    assert accepted_review["acceptance"]["state"] == "accepted"
    assert accepted_review["acceptance"]["reviewRevision"] == review["revision"]
    assert accepted_review["acceptance"].get("acceptedByUserId")
    repeated = client.patch(f"/api/v1/tasks/{task_id}", json={"status": "done", "reviewRevision": review["revision"]})
    assert repeated.status_code == 409


def test_refreshed_review_can_be_accepted_while_thread_conversation_advances(review_app):
    app, client, task_id, thread_id = review_app
    review_url = f"/api/v1/tasks/{task_id}/review"
    store = app.state.session_store
    original = client.get(review_url).json()
    store.append_event(thread_id, relay_event("artifact.created", thread_id, {"artifact": {
        "id": "30000000-0000-4000-8000-000000000001", "kind": "workspace_file",
        "title": "export.csv", "path": "/workspace/export.csv", "createdAt": "2026-11-02T00:00:00Z",
    }}))
    patch_url = f"/api/v1/tasks/{task_id}"
    stale = client.patch(patch_url, json={"status": "done", "reviewRevision": original["revision"]})
    assert stale.status_code == 409, stale.text
    assert stale.json()["detail"] == "task_review_changed"

    refreshed = client.get(review_url).json()
    assert [item["title"] for item in refreshed["artifacts"]] == ["export.csv"]
    store.append_event(thread_id, relay_event("user.message", thread_id, {"text": "Thanks for the update."}))

    accepted = client.patch(patch_url, json={"status": "done", "reviewRevision": refreshed["revision"]})
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["status"] == "done"


@pytest.mark.parametrize("change", ["requirements", "artifact", "round"])
def test_superseded_review_is_refused(review_app, change):
    app, client, task_id, thread_id = review_app
    review = client.get(f"/api/v1/tasks/{task_id}/review").json()
    if change == "requirements":
        app.state.task_store.update_task(task_id, {"description": "Changed requirement"})
    elif change == "artifact":
        app.state.session_store.append_event(thread_id, relay_event("artifact.created", thread_id, {"artifact": {
            "id": "30000000-0000-4000-8000-000000000001", "kind": "workspace_file", "title": "new.csv", "path": "/workspace/new.csv", "createdAt": "2026-11-02T00:00:00Z"}}))
    else:
        app.state.session_store.append_event(thread_id, relay_event("collaboration.round.started", thread_id, {"manifest": {
            "roundId": "new-round", "workScope": {"kind": "task", "taskId": task_id}, "assignments": []}}))
    response = client.patch(f"/api/v1/tasks/{task_id}", json={"status": "done", "reviewRevision": review.get("revision", "missing")})
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "task_review_changed"
    assert app.state.task_store.get_task(task_id)["status"] == "review"


def test_invalid_review_revision_is_not_silently_ignored(review_app):
    _, client, task_id, _ = review_app
    response = client.patch(f"/api/v1/tasks/{task_id}", json={"status": "done", "reviewRevision": 42})
    assert response.status_code == 400, response.text


def test_another_user_cannot_read_or_accept_the_review(review_app):
    app, _, task_id, _ = review_app
    app.state.auth_store.create_account("other", "kestrel-vault-7719", email="other@example.com")
    other = TestClient(app)
    assert other.post("/api/v1/auth/login", json={"username": "other", "password": "kestrel-vault-7719"}).status_code == 200
    assert other.get(f"/api/v1/tasks/{task_id}/review").status_code == 403
    assert other.patch(f"/api/v1/tasks/{task_id}", json={"status": "done", "reviewRevision": "a" * 64}).status_code == 403


def test_deleted_thread_is_not_replaced_with_an_older_review(review_app):
    app, client, task_id, older_thread = review_app
    owner = app.state.auth_store.resolve_user_id("admin")
    newest = app.state.session_store.create_session({
        "workspacePath": "/workspace", "taskGoal": "Retry export", "ownerUserId": owner,
    })["id"]
    app.state.task_store.link_session(task_id, newest)
    app.state.task_store.append_event(task_id, relay_task_event("task.status", task_id, {"status": "review"}))
    later_link = app.state.session_store.create_session({
        "workspacePath": "/workspace", "taskGoal": "Unrelated context", "ownerUserId": owner,
    })["id"]
    app.state.task_store.link_session(task_id, later_link)
    assert client.get(f"/api/v1/tasks/{task_id}/review").json()["sessionId"] == newest
    assert client.delete(f"/api/v1/threads/{newest}").status_code == 204
    review = client.get(f"/api/v1/tasks/{task_id}/review").json()
    assert review["sessionId"] is None
    assert "thread" in review["missing"]
    assert review["canAccept"] is False
    assert client.patch(f"/api/v1/tasks/{task_id}", json={
        "status": "done", "reviewRevision": review["revision"],
    }).status_code == 409
    assert client.get(f"/api/v1/threads/{older_thread}").status_code == 200


def test_task_can_start_again_after_deleting_reviewed_thread(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, _):
        created = client.post("/api/v1/tasks", json={
            "title": "Fix the export", "projectId": project["id"], "assignedAgentId": project["members"][0]["agentId"],
        })
        assert created.status_code == 201, created.text
        task_id = created.json()["id"]
        session_id = app.state.session_store.create_session({
            "workspacePath": node["workspacePath"], "taskGoal": "Fix the export",
            "ownerUserId": project["ownerUserId"], "projectId": project["id"],
        })["id"]
        app.state.task_store.link_session(task_id, session_id)
        app.state.task_store.append_event(task_id, relay_task_event("task.status", task_id, {
            "status": "review", "sessionId": session_id,
        }))
        task_url = f"/api/v1/tasks/{task_id}"
        assert client.delete(f"/api/v1/threads/{session_id}").status_code == 204
        restarted = client.post(f"{task_url}/runs", json={})
        assert restarted.status_code == 202, restarted.text
        body = restarted.json()
        assert body["dispatch"]["state"] == "started", body
        assert body["session"]["id"] != session_id
        assert body["session"]["originTaskId"] == task_id


def test_shared_thread_preserves_origin_and_attributes_files_by_task(review_app):
    app, client, first_id, thread_id = review_app
    owner = app.state.auth_store.resolve_user_id("admin")
    second_id = app.state.task_store.create_task({"title": "Second task", "ownerUserId": owner})["id"]
    app.state.task_store.link_session(second_id, thread_id)

    def activity():
        rows = client.get("/api/v1/threads?view=summary&include=activity").json()["sessions"]
        return next(row["taskActivity"] for row in rows if row["id"] == thread_id)

    assert activity()["origin"]["taskId"] == first_id
    for index, task_id in enumerate((first_id, second_id), 1):
        assignment_id = f"build-{index}"
        run_id = f"30000000-0000-4000-8000-{index:012d}"
        store = app.state.session_store
        store.append_event(thread_id, relay_event("collaboration.round.started", thread_id, {"manifest": {
            "roundId": f"round-{index}", "workScope": {"kind": "task", "taskId": task_id},
            "assignments": [{"assignmentId": assignment_id}],
        }}))
        store.append_event(thread_id, relay_event("agent.started", thread_id, {
            "runId": run_id, "agent": "codex", "assignmentId": assignment_id,
        }))
        store.append_event(thread_id, relay_event("agent.completed", thread_id, {
            "runId": run_id, "agent": "codex", "status": "completed", "exitCode": 0,
        }))
        store.append_event(thread_id, relay_event("artifact.created", thread_id, {"artifact": {
            "id": f"40000000-0000-4000-8000-{index:012d}", "agentRunId": run_id, "kind": "workspace_file",
            "title": f"report-{index}.csv", "path": f"/workspace/report-{index}.csv",
            "createdAt": "2026-12-01T00:00:00Z",
        }}))
    unrelated = app.state.session_store.create_session({
        "workspacePath": "/workspace", "taskGoal": "Another link", "ownerUserId": owner,
    })["id"]
    app.state.task_store.append_event(first_id, relay_task_event("task.status", first_id, {
        "status": "review", "sessionId": thread_id, "roundId": "round-1",
    }))
    app.state.task_store.link_session(first_id, unrelated)
    review = client.get(f"/api/v1/tasks/{first_id}/review").json()
    assert (review["sessionId"], review["roundId"]) == (thread_id, "round-1")
    app.state.task_store.update_task(second_id, {"description": "Later edit to the second Task"})
    assert activity()["origin"]["taskId"] == first_id
    assert [task["taskId"] for task in activity()["relatedTasks"]] == [second_id]
    for index, task_id in enumerate((first_id, second_id), 1):
        files = client.get(f"/api/v1/tasks/{task_id}/artifacts").json()["artifacts"]
        assert [(file["title"], file["taskId"]) for file in files] == [(f"report-{index}.csv", task_id)]

    assert client.delete(f"/api/v1/tasks/{first_id}").status_code == 200
    assert activity()["origin"]["taskId"] == first_id
    assert [task["taskId"] for task in activity()["relatedTasks"]] == [second_id]
    assert client.get(f"/api/v1/threads/{thread_id}").status_code == 200
    assert client.delete(f"/api/v1/tasks/{second_id}").status_code == 200
    assert client.get(f"/api/v1/threads/{thread_id}").status_code == 404


def test_review_cannot_hide_requirement_edits_in_an_acceptance(review_app):
    _, client, task_id, _ = review_app
    review = client.get(f"/api/v1/tasks/{task_id}/review").json()
    response = client.patch(f"/api/v1/tasks/{task_id}", json={"status": "done", "reviewRevision": review["revision"], "description": "Different outcome"})
    assert response.status_code == 400


def test_review_attributes_recorded_reports_to_the_logical_agent(review_app):
    app, client, task_id, thread_id = review_app
    owner = app.state.auth_store.resolve_user_id("admin")
    agent = app.state.agent_store.create_agent(owner, {"displayName": "James", "executorKind": "codex", "defaultRole": "implementer"})
    run_id = "30000000-0000-4000-8000-000000000002"
    store = app.state.session_store
    store.append_event(thread_id, relay_event("collaboration.round.started", thread_id, {"manifest": {
        "roundId": "delivery-round", "workScope": {"kind": "task", "taskId": task_id},
        "assignments": [{"assignmentId": "build", "agentId": agent["id"]}]}}))
    store.append_event(thread_id, relay_event("agent.started", thread_id, {
        "runId": run_id, "agent": "codex", "logicalAgentId": agent["id"], "assignmentId": "build"}))
    store.append_event(thread_id, relay_event("agent.completed", thread_id, {
        "runId": run_id, "agent": "codex", "status": "completed", "exitCode": 0,
        "workResult": {"status": "done", "note": "Fixed export", "evidence": ["CSV checked"], "findings": []}}))
    review = client.get(f"/api/v1/tasks/{task_id}/review").json()
    assert review["roundId"] == "delivery-round"
    assert review["reports"][0]["agentName"] == "James"
    assert review["reports"][0]["evidence"] == ["CSV checked"]
    assert review["verification"] == "not_recorded"


@pytest.mark.parametrize("saved", [False, True])
def test_review_output_link_never_falls_back_to_live_workspace(review_app, monkeypatch, saved):
    app, client, _, thread_id = review_app
    artifact_id = "30000000-0000-4000-8000-000000000001"
    artifact = {
        "id": artifact_id, "kind": "workspace_file", "title": "export.csv", "path": "/workspace/export.csv",
        "workspaceRelativePath": "export.csv", "createdAt": "2026-11-02T00:00:00Z"}
    app.state.session_store.index_workspace_artifact(thread_id, artifact, b"recorded version" if saved else None)
    async def unexpected_live_read(*args):
        pytest.fail("A recorded review must never read the live workspace")
    monkeypatch.setattr("relay.api.threads.artifacts._live_artifact_content", unexpected_live_read)
    response = client.get(f"/api/v1/threads/{thread_id}/artifacts/{artifact_id}?snapshot=1")
    assert response.status_code == (200 if saved else 404), response.text
    if saved:
        assert response.content == b"recorded version"
    else:
        assert response.json()["detail"] == "artifact_snapshot_unavailable"
