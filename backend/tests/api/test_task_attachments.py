from __future__ import annotations

import pytest
from relay.core.computer_identity import computer_id

from test_thread_attachments import PNG
from test_task_workflows import start_task, take, task_workflow
from test_team_workflows import workflow_world
from test_thread_same_computer_targets import _agent, _sync, _world
from test_workflow_progression import decision, finish


def upload(client, filename, body, media_type):
    return client.post(
        "/api/v1/task-attachments",
        params={"filename": filename},
        content=body,
        headers={"Content-Type": media_type},
    )


@pytest.mark.parametrize("project_task", [False, True])
def test_task_saves_private_attachments(monkeypatch, database_io_off_event_loop, project_task):
    with _world(monkeypatch) as (app, client, here, _):
        scope = {}
        if project_task:
            project = app.state.project_store.create_project(
                here["userId"], {"name": "Attachment project", "computerId": computer_id(here), "members": []},
            )
            scope = {"projectId": project["id"]}
        image = upload(client, "diagram.png", PNG, "image/png")
        document = upload(client, "需求.md", b"Read line one.", "application/octet-stream")
        assert image.status_code == 201, image.text
        assert document.status_code == 201, document.text
        attachments = [image.json(), document.json()]
        ids = [item["id"] for item in attachments]

        created = client.post("/api/v1/tasks", json={"title": "Read inputs", "attachmentIds": ids, **scope})
        assert created.status_code == 201, created.text
        assert created.json()["attachments"] == attachments
        path = f"/api/v1/tasks/{created.json()['id']}"
        assert client.get(path, params={"view": "record"}).json()["attachments"] == attachments

        image_path = f"{path}/attachments/{ids[0]}"
        document_path = f"{path}/attachments/{ids[1]}"
        assert client.get(image_path).content == PNG
        downloaded = client.get(document_path)
        assert downloaded.content == b"Read line one."
        assert downloaded.headers["Content-Disposition"].startswith("attachment;")
        assert downloaded.headers["X-Content-Type-Options"] == "nosniff"

        reused = client.post("/api/v1/tasks", json={"title": "Other", "attachmentIds": ids, **scope})
        assert reused.status_code == 400, reused.text
        edited = client.patch(path, json={"attachmentIds": [ids[1]]})
        assert edited.status_code == 200, edited.text
        assert edited.json()["attachments"] == attachments[1:]
        assert client.get(image_path).status_code == 404
        assert client.get(document_path).status_code == 200

        app.state.auth_store.create_account("alice", "kestrel-vault-7720", email="alice@example.com")
        client.cookies.clear()
        assert client.get(document_path).status_code == 401
        assert client.post("/api/v1/auth/login", json={
            "username": "alice", "password": "kestrel-vault-7720",
        }).status_code == 200
        assert client.get(document_path).status_code == 403
        assert client.patch(path, json={"attachmentIds": []}).status_code == 403


def test_task_attachment_limits_and_type_validation(monkeypatch):
    with _world(monkeypatch) as (_, client, _, _):
        assert upload(client, "diagram.png", b"not an image", "image/png").status_code == 400
        assert upload(client, "file.html", b"<html>", "text/html").status_code == 400
        assert upload(client, "../notes.txt", b"notes", "text/plain").status_code == 400
        oversized = 10 * 1024 * 1024 + 1
        assert upload(client, "notes.txt", b"x" * oversized, "text/plain").status_code == 413
        assert client.post("/api/v1/task-attachments?filename=notes.txt", content=b"short", headers={
            "Content-Length": str(oversized),
        }).status_code == 413
        assert upload(client, "notes.txt", iter([b"x" * (oversized - 1), b"y"]), "text/plain").status_code == 413
        assert client.post("/api/v1/tasks", json={
            "title": "Invalid inputs", "attachmentIds": ["not-an-id"],
        }).status_code == 400
        legacy = client.post("/api/v1/tasks", json={"title": "No attachments"})
        assert legacy.status_code == 201
        assert legacy.json()["attachments"] == []


def _download_for_command(client, node, command, attachment, *, cached=False, **query):
    return client.get(
        f"/api/v1/daemon-nodes/{node}/task-attachments/{attachment['id']}",
        params={"commandId": command["id"], "leaseId": command["leaseId"], **query},
        headers={"Authorization": f"Bearer token_{node}",
                 **({"If-None-Match": f'"{attachment["sha256"]}"'} if cached else {})},
    )


def test_deleted_computer_attachment_download_returns_terminal_status(monkeypatch):
    with _world(monkeypatch) as (app, client, here, _):
        app.state.registry.retire_deleted(here["id"])
        response = client.get(
            f"/api/v1/daemon-nodes/{here['id']}/task-attachments/unavailable",
            headers={"Authorization": f"Bearer token_{here['id']}"},
        )
        assert response.status_code == 410, response.text


def test_standalone_task_delivers_only_frozen_files_to_its_active_lease(monkeypatch):
    with _world(monkeypatch) as (app, client, here, there):
        app.state.registry.update_status(here["id"], {
            "capabilities": [*here["capabilities"], "task-workspaces", "task-attachments"],
        })
        agent = _agent(app, here, "Builder", "codex")
        _sync(app, here)
        image = upload(client, "diagram.png", PNG, "image/png").json()
        document = upload(client, "evidence.txt", b"version one", "text/plain").json()
        created = client.post("/api/v1/tasks", json={
            "title": "Use supplied inputs", "description": "Read evidence.txt only.",
            "computerId": computer_id(here), "assignedAgentId": agent["id"],
            "attachmentIds": [image["id"], document["id"]],
        })
        assert created.status_code == 201, created.text
        task = created.json()
        start_task(client, task)
        [command] = app.state.registry.take_commands(here["id"], "token_node_here")
        assert command["taskAttachments"] == [image, document]
        assert "Read evidence.txt only." in command["taskGoal"]
        assert client.patch(f"/api/v1/tasks/{task['id']}", json={"attachmentIds": []}).status_code == 200
        assert _download_for_command(client, here["id"], command, document).content == b"version one"
        with monkeypatch.context() as patch:
            patch.setattr(app.state.task_store, "read_task_attachment", lambda *_: pytest.fail("unexpected blob read"))
            assert _download_for_command(client, here["id"], command, document, cached=True).status_code == 304
        assert _download_for_command(client, here["id"], command, document, cached=True, leaseId="stale").status_code == 404
        assert _download_for_command(client, there["id"], command, document).status_code == 404
        assert _download_for_command(client, here["id"], command, document, leaseId="stale").status_code == 404
        assert _download_for_command(client, here["id"], command, document, commandId="unknown").status_code == 404
        unattached = upload(client, "other.txt", b"not in this run", "text/plain").json()
        assert _download_for_command(client, here["id"], command, unattached).status_code == 404
        app.state.daemon_store.retire_command(command["id"], "test completed")
        assert _download_for_command(client, here["id"], command, document).status_code == 404


def test_older_computer_refuses_an_attachment_task_without_failing_the_computer(monkeypatch):
    with _world(monkeypatch) as (app, client, here, _):
        registry = app.state.registry
        registry.update_status(here["id"], {"capabilities": [*here["capabilities"], "task-workspaces"]})
        agent = _agent(app, here, "Builder", "codex")
        _sync(app, here)
        attached = upload(client, "brief.txt", b"instructions", "text/plain").json()
        task = client.post("/api/v1/tasks", json={
            "title": "Use a file", "computerId": computer_id(here), "assignedAgentId": agent["id"],
            "attachmentIds": [attached["id"]],
        }).json()

        response = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert response.status_code == 202, response.text
        assert response.json()["dispatch"]["state"] == "rejected"
        assert response.json()["dispatch"]["code"] == "task_attachment_client_update_required"
        assert response.json()["session"] is None
        assert registry.get(here["id"])["status"] == "ready"
        assert registry.take_commands(here["id"], "token_node_here") == []


def test_older_computer_refuses_an_attachment_workflow_before_staging_its_first_step(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        attached = upload(client, "brief.txt", b"instructions", "text/plain").json()
        task, _ = task_workflow(client, project, payload, attachmentIds=[attached["id"]])

        response = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert response.status_code == 202, response.text
        assert response.json()["dispatch"]["state"] == "rejected"
        assert response.json()["dispatch"]["code"] == "task_attachment_client_update_required"
        assert response.json()["session"] is None
        assert client.get(f"/api/v1/tasks/{task['id']}").json()["linkedSessionIds"] == []
        assert app.state.registry.get(node["id"])["status"] == "ready"


def test_workflow_task_keeps_attachments_across_edits_retries_and_steps(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        registry = app.state.registry
        registry.update_status(node["id"], {"capabilities": [*node["capabilities"], "task-attachments"]})
        version_one = upload(client, "brief.txt", b"version one", "text/plain").json()
        version_two = upload(client, "brief.txt", b"version two", "text/plain").json()
        task, _ = task_workflow(client, project, payload, description="Original task brief", attachmentIds=[version_one["id"]])
        session = start_task(client, task)
        first, = take(registry, node)
        assert first["taskAttachments"] == [version_one]
        assert "Original task brief" in first["taskGoal"]
        edited = client.patch(f"/api/v1/tasks/{task['id']}", json={
            "attachmentIds": [version_two["id"]], "description": "Updated task brief",
        })
        assert edited.status_code == 200, edited.text
        finish(registry, node, first, {})

        path = f"/api/v1/threads/{session['id']}"
        blocked = client.get(path).json()
        retried = client.post(f"{path}/workflow-decisions", json=decision(blocked, "retry"))
        assert retried.status_code == 200, retried.text
        next_attempt, = take(registry, node)
        assert next_attempt["taskAttachments"] == [version_one]
        assert "Original task brief" in next_attempt["taskGoal"]
        assert "Updated task brief" not in next_attempt["taskGoal"]
        assert _download_for_command(client, node["id"], next_attempt, version_one).content == b"version one"
        assert _download_for_command(client, node["id"], next_attempt, version_two).status_code == 404
        finish(registry, node, next_attempt, {"Design": "design ready"})

        parked = client.get(path).json()
        approved = client.post(f"{path}/workflow-decisions", json=decision(parked, "approve"))
        assert approved.status_code == 200, approved.text
        next_step, = take(registry, node)
        assert next_step["taskAttachments"] == [version_one]
        assert "Original task brief" in next_step["taskGoal"]
        assert "Updated task brief" not in next_step["taskGoal"]
        finish(registry, node, next_step, {"URL": "https://example.test"})

        task_path = f"/api/v1/tasks/{task['id']}"
        assert client.patch(task_path, json={"status": "assigned"}).status_code == 200
        assert start_task(client, task)["id"] == session["id"]
        new_run, = take(registry, node)
        assert new_run["taskAttachments"] == [version_two]
        assert "Updated task brief" in new_run["taskGoal"]
