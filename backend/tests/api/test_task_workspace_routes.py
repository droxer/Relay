from __future__ import annotations

from automation_helpers import computer_for_automation

from automation_helpers import WEEKLY_TRIGGERS

import asyncio
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from relay.app import create_app
from relay.core.computer_identity import computer_id
from relay.sessions.controller import SessionController
from user_ids import user_id

ADMIN_PASSWORD = "kestrel-vault-7719"
ALICE = user_id("alice")


def _bootstrap(client: TestClient) -> None:
    assert (
        client.post(
            "/api/v1/auth/bootstrap",
            json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": ADMIN_PASSWORD},
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v1/admin/users",
            json={
                "userId": "alice",
                "username": "alice",
                "email": "alice@example.com", "password": "userpass",
                "displayName": "Alice",
            },
        ).status_code
        == 201
    )


def _login_alice(client: TestClient) -> None:
    assert client.post("/api/v1/auth/logout").status_code == 200
    assert (
        client.post(
            "/api/v1/auth/login",
            json={"username": "alice", "password": "userpass"},
        ).status_code
        == 200
    )


def _register_node(app, node_id: str, machine_id: str, capabilities: list[str], *, capacity: int = 1) -> dict:
    return app.state.registry.register(
        {
            "sandboxId": node_id,
            "userId": ALICE,
            "token": f"token_{node_id}",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", *capabilities],
            "status": "ready",
            "workspacePath": "/workspace/relay",
            "workspaceId": machine_id,
            "maxConcurrentRuns": capacity,
        }
    )


def _agent(client: TestClient, node: dict, name: str = "Runner") -> dict:
    # The node is already live, so declaring the agent auto-places it. This
    # route requires an admin session; the bearer admin token works
    # regardless of which user's cookie the client currently carries.
    response = client.post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": ALICE,
            "displayName": name,
            "executorKind": "codex",
            "defaultRole": "implementer",
            "computerId": computer_id(node),
        },
        headers={"Authorization": "Bearer admin_token"},
    )
    assert response.status_code == 201, response.text
    return response.json()["agent"]


async def _stub_dispatch(_ctx: Any, node: dict, command: dict) -> dict:
    if command["type"] == "workspace.list":
        return {
            "type": "workspace.listing",
            "path": command["path"],
            "exists": True,
            "entries": [],
        }
    return {
        "type": "workspace.file",
        "path": command["path"],
        "bytes": 5,
        "isBinary": False,
        "truncated": False,
        "contentBase64": "aGVsbG8=",
    }


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setattr("relay.api.tasks.workspace_files.dispatch_workspace_command", _stub_dispatch)
    with TemporaryDirectory() as root:
        app = create_app(root)
        test_client = TestClient(app)
        _bootstrap(test_client)
        _login_alice(test_client)
        yield test_client


@pytest.fixture
def other_user(client: TestClient):
    app = client.app
    assert (
        client.post(
            "/api/v1/admin/accounts",
            json={
                "username": "worker",
                "email": "worker@example.com", "password": "userpass",
                "role": "user",
                "userId": "worker",
            },
            headers={"Authorization": "Bearer admin_token"},
        ).status_code
        == 201
    )
    worker_client = TestClient(app)
    assert (
        worker_client.post(
            "/api/v1/auth/login",
            json={"username": "worker", "password": "userpass"},
        ).status_code
        == 200
    )
    token = worker_client.cookies.get("relay_session")
    return SimpleNamespace(headers={"Cookie": f"relay_session={token}"})


@pytest.fixture
def task_with_run(client: TestClient):
    app = client.app

    def _make(*, capabilities: list[str]) -> tuple[dict, dict]:
        node = _register_node(app, "node_alice", "machine-alice", capabilities)
        agent = _agent(client, node)
        created = app.state.task_store.create_task(
            {
                "title": "Ship the report",
                "sourceRoutineId": "routine_nightly",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
                "assignedAgent": agent["executorKind"],
                "status": "assigned",
            },
        )
        result = asyncio.run(app.state.task_scheduler.tick())
        assert result.dispatched == 1
        task = client.get(f"/api/v1/tasks/{created['id']}").json()
        return task, node

    return _make


@pytest.fixture
def backlog_task(client: TestClient):
    created = client.post(
        "/api/v1/tasks",
        json={
            "title": "Not started yet",
            "ownerUserId": ALICE,
            "assigneeUserId": ALICE,
        },
    )
    assert created.status_code == 201, created.text
    return created.json()


@pytest.fixture
def routine_with_occurrence(client: TestClient):
    app = client.app

    def _make(*, capabilities: list[str]) -> tuple[dict, dict, dict]:
        node = _register_node(app, "node_alice_routine", "machine-alice-routine", capabilities)
        agent = _agent(client, node, name="Routine Runner")
        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=agent),
                "title": "Weekly report",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
                "isRoutine": True,
                "routineState": "active",
                "routineTriggers": WEEKLY_TRIGGERS,
            },
        )
        assert created.status_code == 201, created.text
        start = client.post(f"/api/v1/tasks/{created.json()['id']}/runs", json={})
        assert start.status_code == 202, start.text
        occurrence = start.json()["task"]
        routine = client.get(f"/api/v1/tasks/{created.json()['id']}").json()
        return routine, occurrence, node

    return _make


def test_owner_lists_the_task_workspace(client, task_with_run):
    task, node = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    response = client.get(f"/api/v1/tasks/{task['id']}/workspace/files")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["taskId"] == task["id"]
    assert body["nodeId"] == node["id"]
    assert body["scope"] == "shared"


def test_another_user_cannot_read_the_task_workspace(client, task_with_run, other_user):
    task, _ = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    response = client.get(
        f"/api/v1/tasks/{task['id']}/workspace/files",
        headers=other_user.headers,
    )
    assert response.status_code == 403


def test_node_without_shared_read_reports_placement_unavailable(client, task_with_run):
    task, _ = task_with_run(capabilities=["task-workspaces"])
    response = client.get(f"/api/v1/tasks/{task['id']}/workspace/files")
    assert response.status_code == 503
    assert response.json()["detail"]["reason"] == "workspace-unsupported"


def test_task_that_never_dispatched_reports_not_created(client, backlog_task):
    response = client.get(f"/api/v1/tasks/{backlog_task['id']}/workspace/files")
    assert response.status_code == 409
    assert response.json()["detail"]["reason"] == "workspace-not-created"


def test_routine_lists_its_occurrence_directories(client, routine_with_occurrence):
    routine, occurrence, node = routine_with_occurrence(
        capabilities=["task-workspaces", "workspace-read-shared"]
    )
    response = client.get(f"/api/v1/tasks/{routine['id']}/workspace/files")
    assert response.status_code == 200, response.text
    assert response.json()["taskId"] == routine["id"]
    assert response.json()["nodeId"] == node["id"]


def test_reads_a_file_from_the_task_workspace(client, task_with_run):
    task, _ = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    response = client.get(
        f"/api/v1/tasks/{task['id']}/workspace/file", params={"path": "report.md"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["taskId"] == task["id"]


def test_project_task_browses_the_recorded_project_workspace(
    client, backlog_task, monkeypatch
):
    app = client.app
    node = _register_node(
        app,
        "node_alice_project",
        "machine-alice-project",
        ["project-workspaces", "workspace-read-shared"],
    )
    controller = SessionController(
        app.state.session_store,
        task_store=app.state.task_store,
        task_id=backlog_task["id"],
        workspace_path=node["workspacePath"],
        owner_user_id=ALICE,
        project_id="prj_launch",
        workspace_layout="project",
        workspace_subpath="projects/prj_launch",
        daemon_node_id=node["id"],
    )
    controller.create_session(backlog_task["title"], ["human", "codex"])
    captured: dict[str, Any] = {}

    async def capture_dispatch(_ctx: Any, _node: dict, command: dict) -> dict:
        captured.update(command)
        return {
            "type": "workspace.listing",
            "path": command["path"],
            "exists": True,
            "entries": [],
        }

    monkeypatch.setattr(
        "relay.api.tasks.workspace_files.dispatch_workspace_command", capture_dispatch
    )

    response = client.get(
        f"/api/v1/tasks/{backlog_task['id']}/workspace/files"
    )

    assert response.status_code == 200, response.text
    assert captured["workspaceLayout"] == "project"
    assert captured["workspaceSubpath"] == "projects/prj_launch"


@pytest.mark.parametrize("supports_merge, does_merge", [(False, False), (True, False), (True, True)])
def test_activity_listing_merges_compatibility_roots(client, backlog_task, monkeypatch, supports_merge, does_merge):
    app = client.app
    capabilities = ["project-workspaces", "workspace-read-shared"]
    if supports_merge:
        capabilities.append("workspace-list-thread-records")
    node = _register_node(app, "node_alice_activity", "activity-computer", capabilities)
    assert ("workspace-list-thread-records" in node["capabilities"]) is supports_merge
    controller = SessionController(
        app.state.session_store, task_store=app.state.task_store, task_id=backlog_task["id"],
        workspace_path=node["workspacePath"], owner_user_id=ALICE,
        project_id="prj_launch", workspace_layout="project", workspace_subpath="projects/prj_launch",
        daemon_node_id=node["id"],
    )
    controller.create_session(backlog_task["title"], ["human", "codex"])

    commands = []

    def entry(path: str) -> dict:
        return {"name": path.split("/")[-1], "path": path, "kind": "directory"}

    async def dispatch(_ctx: Any, _node: dict, command: dict) -> dict:
        commands.append(command)
        path = command["path"]
        entries = [entry(f"{path}/both")] if path != "threads" else [entry("threads/older"), entry("threads/both")]
        merged = {"threadRecordsMerged": True} if command.get("threadRecordsMaxBytes") and does_merge else {}
        return {
            "type": "workspace.listing", "path": path, "exists": True,
            "entries": [*entries, entry("threads/older")] if merged else entries, **merged,
        }

    monkeypatch.setattr("relay.api.tasks.workspace_files.dispatch_workspace_command", dispatch)
    response = client.get(f"/api/v1/tasks/{backlog_task['id']}/workspace/files", params={
        "path": ".relay/threads", "view": "activity",
    })
    assert response.status_code == 200, response.text
    assert response.json()["threadRecordsMerged"] is True
    assert [row["path"] for row in response.json()["entries"]] == [".relay/threads/both", "threads/older"]
    assert [command["path"] for command in commands] == ([".relay/threads"] if does_merge else [".relay/threads", ".threads", "threads"])
    assert commands[0].get("threadRecordsMaxBytes") == (app.state.settings.max_json_body_bytes if supports_merge else None)


def test_task_workspace_rejects_a_daemon_that_lost_task_workspace_support(
    client, backlog_task
):
    app = client.app
    node = _register_node(
        app,
        "node_alice_downgraded",
        "machine-alice-downgraded",
        ["task-workspaces", "workspace-read-shared"],
    )
    controller = SessionController(
        app.state.session_store,
        task_store=app.state.task_store,
        task_id=backlog_task["id"],
        workspace_path=node["workspacePath"],
        owner_user_id=ALICE,
        workspace_layout="task",
        workspace_subpath=f"tasks/{backlog_task['id']}",
        daemon_node_id=node["id"],
    )
    controller.create_session(backlog_task["title"], ["human", "codex"])
    _register_node(
        app,
        node["id"],
        "machine-alice-downgraded",
        ["workspace-read-shared"],
    )

    response = client.get(
        f"/api/v1/tasks/{backlog_task['id']}/workspace/files"
    )

    assert response.status_code == 503
    assert response.json()["detail"]["reason"] == "workspace-unsupported"


@pytest.mark.parametrize("newest_online", [True, False])
def test_legacy_workspace_uses_the_newest_thread_without_hydrating_history(
    client, backlog_task, newest_online, monkeypatch,
):
    app = client.app
    capabilities = ["task-workspaces", "workspace-read-shared"]
    older = _register_node(
        app, "node_alice_older", "machine-alice-older", capabilities
    )
    newest = _register_node(
        app, "node_alice_newest", "machine-alice-newest", capabilities
    )
    for node in (older, newest):
        controller = SessionController(
            app.state.session_store,
            task_store=app.state.task_store,
            task_id=backlog_task["id"],
            workspace_path=node["workspacePath"],
            owner_user_id=ALICE,
            workspace_layout="task",
            workspace_subpath=f"tasks/{backlog_task['id']}",
            daemon_node_id=node["id"],
        )
        controller.create_session(backlog_task["title"], ["human", "codex"])
    if not newest_online:
        app.state.registry.delete(newest["id"])

    def reject_full_history(_session_id):
        pytest.fail("Workspace routing must not hydrate the full Thread history")

    monkeypatch.setattr(app.state.session_store, "get_session", reject_full_history)

    response = client.get(
        f"/api/v1/tasks/{backlog_task['id']}/workspace/files"
    )

    if newest_online:
        assert response.status_code == 200, response.text
        assert response.json()["nodeId"] == newest["id"]
    else:
        assert response.status_code == 503
        assert response.json()["detail"]["reason"] == "computer-offline"


def test_falls_back_to_an_older_session_when_the_newest_was_deleted(client, task_with_run):
    # The newest linked session is hard-deleted without unlinking (the path a
    # direct store deletion takes, as opposed to the API's unlink-aware
    # delete). The task's linkedSessionIds still names it, so resolving the
    # workspace node must skip the now-missing session rather than 500.
    task, node = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    app = client.app
    older_session_id = task["linkedSessionIds"][0]

    controller = SessionController(
        app.state.session_store,
        task_store=app.state.task_store,
        task_id=task["id"],
        workspace_path=node["workspacePath"],
        owner_user_id=ALICE,
        workspace_layout="task",
        daemon_node_id=node["id"],
    )
    newest_session_id = controller.create_session(task["title"], ["human", "codex"])["id"]
    app.state.session_store.delete_session(newest_session_id)

    task = client.get(f"/api/v1/tasks/{task['id']}").json()
    assert newest_session_id in task["linkedSessionIds"]
    assert older_session_id in task["linkedSessionIds"]

    response = client.get(f"/api/v1/tasks/{task['id']}/workspace/files")
    assert response.status_code == 200, response.text
    assert response.json()["nodeId"] == node["id"]


def test_durable_binding_survives_deletion_of_all_sessions(client, task_with_run):
    task, node = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    app = client.app
    only_session_id = task["linkedSessionIds"][0]
    app.state.session_store.delete_session(only_session_id)

    response = client.get(f"/api/v1/tasks/{task['id']}/workspace/files")
    assert response.status_code == 200
    assert response.json()["workspaceLayout"] == "task"


def test_linking_an_unrelated_thread_does_not_replace_the_task_binding(client, task_with_run):
    # A session recorded under a non-"task" layout (a legacy task, or a
    # dispatch that degraded because the node lacked task-workspaces) would
    # source a node whose files live elsewhere. Browsing must not claim the
    # task's workspace is empty in that case.
    task, node = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    app = client.app
    # The dispatched session already carries the "task" layout; replace it
    # with a "thread"-layout one so no eligible session remains, matching a
    # task whose only recorded session predates or degraded from that layout.
    app.state.session_store.delete_session(task["linkedSessionIds"][0])

    controller = SessionController(
        app.state.session_store,
        task_store=app.state.task_store,
        task_id=task["id"],
        workspace_path=node["workspacePath"],
        owner_user_id=ALICE,
        workspace_layout="thread",
        daemon_node_id=node["id"],
    )
    controller.create_session(task["title"], ["human", "codex"])

    response = client.get(f"/api/v1/tasks/{task['id']}/workspace/files")
    assert response.status_code == 200
    assert response.json()["workspaceLayout"] == "task"


def test_browse_uses_recorded_subpath_after_daemon_replacement(client, backlog_task, monkeypatch):
    app = client.app
    old = _register_node(app, "old-runtime", "stable-machine", ["task-workspaces", "workspace-read-shared"])
    controller = SessionController(app.state.session_store, task_store=app.state.task_store,
        task_id=backlog_task["id"], owner_user_id=ALICE, workspace_path=old["workspacePath"],
        workspace_layout="task", workspace_subpath="tasks/original-location", daemon_node_id=old["id"],
        computer_id=computer_id(old))
    controller.create_session("Keep files", ["human", "codex"])
    app.state.registry.delete(old["id"])
    new = _register_node(app, "new-runtime", "stable-machine", ["task-workspaces", "workspace-read-shared"])
    captured = {}
    async def dispatch(ctx, node, command):
        captured.update(command)
        return {"type": "workspace.listing", "path": "", "exists": True, "entries": []}
    monkeypatch.setattr("relay.api.tasks.workspace_files.dispatch_workspace_command", dispatch)
    response = client.get(f"/api/v1/tasks/{backlog_task['id']}/workspace/files")
    assert response.status_code == 200, response.text
    assert response.json()["nodeId"] == new["id"]
    assert captured["workspaceSubpath"] == "tasks/original-location"


def test_wait_status_tracks_daemon_queue_events_and_clears_on_acquire(client, task_with_run, monkeypatch):
    task, node = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    app = client.app
    token = f"token_{node['id']}"
    [command] = app.state.registry.take_commands(node["id"], token)
    event = {"type": "run.workspace", "commandId": command["id"],
             "leaseId": command.get("leaseId"), "sessionId": command["sessionId"],
             "runId": command["runId"], "agent": command["agent"], "waiting": True}
    url = f"/api/v1/daemon-nodes/{node['id']}/events"
    response = client.post(url, json=event, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    def reject_history(*_args, **_kwargs):
        pytest.fail("Workspace wait polls must use the current Task record and indexed run lookups")

    with monkeypatch.context() as scoped:
        scoped.setattr(app.state.task_store, "get_task", reject_history)
        scoped.setattr(app.state.daemon_store, "list_active_runs", reject_history)
        status = client.get(f"/api/v1/tasks/{task['id']}/workspace/status")
    assert status.json() == {"waiting": True}
    response = client.post(url, json={**event, "waiting": False}, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    assert client.get(f"/api/v1/tasks/{task['id']}/workspace/status").json() == {"waiting": False}


@pytest.mark.parametrize("automation", [False, True])
def test_standalone_dispatch_scope_matches_its_durable_workspace(client, automation):
    app = client.app
    node = _register_node(app, "scope-node", "scope-machine", ["task-workspaces", "artifact-layout"])
    agent = _agent(client, node)
    task = app.state.task_store.create_task({
        "title": "Run standalone work", "ownerUserId": ALICE, "assigneeUserId": ALICE,
        "assignedAgentId": agent["id"], "assignedAgent": "codex", "status": "assigned",
        "computerId": computer_id(node),
        **({"sourceRoutineId": "routine-scope"} if automation else {}),
    })
    assert asyncio.run(app.state.task_scheduler.tick()).dispatched == 1
    [command] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert command["workspaceScope"] == {
        "computerId": computer_id(node), "taskId": task["id"],
        **({"automationId": "routine-scope"} if automation else {}),
    }
    assert command["workspaceLayout"] == "task"
    assert command["workspaceSubpath"] == f"tasks/{'routine-scope' if automation else task['id']}"


@pytest.mark.parametrize("automation,shared", [(False, True), (True, True), (True, False)])
def test_followup_message_keeps_standalone_workspace_scope(client, automation, shared):
    app = client.app
    node = _register_node(app, "scope-node", "scope-machine", ["task-workspaces", "artifact-layout"])
    agent = _agent(client, node)
    task = app.state.task_store.create_task({
        "title": "Finished work", "ownerUserId": ALICE, "assignedAgentId": agent["id"],
        **({"sourceRoutineId": "routine-scope"} if automation else {}),
    })
    subpath = f"tasks/{'routine-scope' if automation else task['id']}"
    if automation and not shared:
        subpath += f"/{task['id']}"
    session = SessionController(
        app.state.session_store, task_store=app.state.task_store, task_id=task["id"],
        owner_user_id=ALICE, workspace_path=node["workspacePath"], daemon_node_id=node["id"],
        computer_id=computer_id(node), workspace_layout="task", workspace_subpath=subpath,
    ).create_session("Finished work", ["human", "codex"])
    before = app.state.task_store.get_task(task["id"])
    response = client.post(f"/api/v1/threads/{session['id']}/messages", json={
        "text": "Explain the result", "intent": "discuss", "addressAgentIds": [agent["id"]],
    })
    assert response.status_code == 202, response.text
    [command] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert command["workspaceScope"] == {
        "computerId": computer_id(node), "taskId": task["id"],
        **({"automationId": "routine-scope"} if automation else {}),
    }
    assert command["workspaceSubpath"] == subpath
    assert command["artifactsDir"] == (f"artifacts/{task['id']}" if automation and shared else "artifacts")
    request = app.state.daemon_store.active_run_request_for_session_any_node(session["id"])
    assert not request.get("taskId")  # Workspace identity never claims execution.
    assert app.state.task_store.get_task(task["id"]) == before


@pytest.mark.parametrize("capacity", [1, 5])
def test_followup_distinguishes_the_same_threads_active_task_run(client, capacity):
    app = client.app
    node = _register_node(app, "task-node", "task-machine", ["task-workspaces"], capacity=capacity)
    agent = _agent(client, node)
    app.state.task_store.create_task({
        "title": "Scheduled work", "ownerUserId": ALICE, "assigneeUserId": ALICE,
        "assignedAgentId": agent["id"], "assignedAgent": "codex", "status": "assigned",
        "computerId": computer_id(node),
    })
    assert asyncio.run(app.state.task_scheduler.tick()).dispatched == 1
    [command] = app.state.registry.take_commands(node["id"], "token_task-node")
    assert app.state.registry.is_dispatchable(node["id"])
    thread_id = command["sessionId"]
    payload = {"text": "Explain the result", "intent": "discuss", "userMessageId": "evt_followup"}

    response = client.post(f"/api/v1/threads/{thread_id}/messages", json=payload)

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "thread_run_active"
    assert all(event["id"] != "evt_followup" for event in app.state.session_store.get_session(thread_id)["events"])


def test_task_admission_rejects_another_computer_even_without_dispatch_helper(client, task_with_run):
    task, node = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    other = _register_node(client.app, "other", "other-machine", ["task-workspaces"])
    with pytest.raises(ValueError, match="workspace_unavailable"):
        asyncio.run(client.app.state.backend.run(other["id"], {
            "taskId": task["id"], "taskGoal": "Continue", "assignments": [{"agent": "codex"}],
            "actorUserId": ALICE,
        }))
    binding = client.app.state.task_store.get_task(task["id"])["workspaceBinding"]
    assert binding["computerId"] == computer_id(node)


def test_task_workspace_status_denies_other_user(client, task_with_run, other_user):
    task, _ = task_with_run(capabilities=["task-workspaces", "workspace-read-shared"])
    response = client.get(f"/api/v1/tasks/{task['id']}/workspace/status", headers=other_user.headers)
    assert response.status_code == 403


def test_task_artifacts_batches_linked_thread_metadata_without_event_logs(client, backlog_task, monkeypatch):
    from sqlalchemy import event

    app = client.app
    task_id = backlog_task["id"]
    sessions = app.state.session_store
    from relay.core.ids import new_database_id

    latest = None
    for index in range(8):
        session = sessions.create_session({
            "taskGoal": f"Pass {index}", "workspacePath": "/workspace", "ownerUserId": ALICE,
        })
        app.state.task_store.link_session(task_id, session["id"])
        latest, _ = sessions.index_workspace_artifact(session["id"], {
            "id": new_database_id(), "kind": "workspace_file", "title": "result.txt",
            "path": "/workspace/result.txt", "workspaceRelativePath": "result.txt",
            "createdAt": f"2026-11-{index + 1:02}T00:00:00.000Z",
        }, str(index).encode())

    def reject_history(*_args, **_kwargs):
        pytest.fail("Artifact metadata does not need Thread or Task history")

    monkeypatch.setattr(sessions, "get_session", reject_history)
    monkeypatch.setattr(app.state.task_store, "get_task", reject_history)
    reads = []

    def capture(_conn, _cursor, statement, *_args):
        if "FROM sessions" in statement:
            reads.append(statement)

    event.listen(sessions.engine, "before_cursor_execute", capture)
    try:
        response = client.get(f"/api/v1/tasks/{task_id}/artifacts")
    finally:
        event.remove(sessions.engine, "before_cursor_execute", capture)
    assert response.status_code == 200
    assert latest is not None
    assert [item["id"] for item in response.json()["artifacts"]] == [latest["id"]]
    assert len(reads) == 1


def _thread_with_unsnapshotted_artifact(app, backlog_task, node) -> tuple[dict, dict]:
    from relay.core.ids import new_database_id, now_iso

    session = SessionController(
        app.state.session_store,
        task_store=app.state.task_store,
        task_id=backlog_task["id"],
        workspace_path=node["workspacePath"],
        owner_user_id=ALICE,
        workspace_layout="task",
        workspace_subpath=f"tasks/{backlog_task['id']}",
        daemon_node_id=node["id"],
        computer_id=computer_id(node),
    ).create_session(backlog_task["title"], ["human", "codex"])
    artifact = {
        "id": new_database_id(),
        "kind": "workspace_file",
        "title": "fetch.mjs",
        "path": f"/workspace/relay/tasks/{backlog_task['id']}/tools/fetch.mjs",
        "workspaceRelativePath": "tools/fetch.mjs",
        "createdAt": now_iso(),
        "contentType": "application/octet-stream",
        "bytes": 5,
        "snapshotSkipped": "not-snapshotable-type",
    }
    app.state.session_store.index_workspace_artifact(session["id"], artifact, None)
    return session, artifact


def test_unsnapshotted_artifact_reads_live_from_its_thread_workspace(
    client, backlog_task, monkeypatch
):
    app = client.app
    node = _register_node(
        app, "node_alice_live", "machine-alice-live",
        ["task-workspaces", "workspace-read-shared"],
    )
    session, artifact = _thread_with_unsnapshotted_artifact(app, backlog_task, node)
    captured: dict[str, Any] = {}

    async def capture_dispatch(ctx: Any, target: dict, command: dict) -> dict:
        captured.update(command, nodeId=target["id"])
        return await _stub_dispatch(ctx, target, command)

    monkeypatch.setattr(
        "relay.api.threads.artifacts.dispatch_workspace_command", capture_dispatch
    )

    response = client.get(
        f"/api/v1/threads/{session['id']}/artifacts/{artifact['id']}"
    )

    assert response.status_code == 200, response.text
    assert response.content == b"hello"
    assert response.headers["content-disposition"].startswith("attachment;")
    assert "sandbox" in response.headers["content-security-policy"]
    assert captured["type"] == "workspace.read"
    assert captured["path"] == "tools/fetch.mjs"
    assert captured["workspaceLayout"] == "task"
    assert captured["workspaceSubpath"] == f"tasks/{backlog_task['id']}"
    assert captured["nodeId"] == node["id"]


def test_unsnapshotted_artifact_past_the_live_limit_is_refused(
    client, backlog_task, monkeypatch
):
    app = client.app
    node = _register_node(
        app, "node_alice_big", "machine-alice-big",
        ["task-workspaces", "workspace-read-shared"],
    )
    session, artifact = _thread_with_unsnapshotted_artifact(app, backlog_task, node)

    async def truncated_dispatch(_ctx: Any, _node: dict, command: dict) -> dict:
        return {**await _stub_dispatch(_ctx, _node, command), "truncated": True}

    monkeypatch.setattr(
        "relay.api.threads.artifacts.dispatch_workspace_command", truncated_dispatch
    )

    response = client.get(
        f"/api/v1/threads/{session['id']}/artifacts/{artifact['id']}"
    )

    assert response.status_code == 413
    assert response.json()["detail"]["reason"] == "artifact-too-large"


@pytest.mark.parametrize("original_root_available", [True, False])
def test_unsnapshotted_artifact_preserves_its_recorded_workspace_root(
    client, backlog_task, monkeypatch, original_root_available
):
    app = client.app
    capabilities = ["task-workspaces", "workspace-read-shared"]
    original = _register_node(app, "original-root", "same-machine", capabilities)
    session, artifact = _thread_with_unsnapshotted_artifact(app, backlog_task, original)
    original = {**original, "online": True, "stale": False, "retiredAt": None}
    other = _register_node(app, "other-root", "same-machine", capabilities)
    other = {
        **other, "workspacePath": "/other/workspace",
        "online": True, "stale": False, "retiredAt": None,
    }
    # A computer identity identifies the machine, not its workspace directory.
    monkeypatch.setattr(
        app.state.registry,
        "monitor_nodes",
        lambda: [other, original] if original_root_available else [other],
    )
    targets = []

    async def capture_dispatch(ctx: Any, target: dict, command: dict) -> dict:
        targets.append(target)
        return await _stub_dispatch(ctx, target, command)

    monkeypatch.setattr(
        "relay.api.threads.artifacts.dispatch_workspace_command", capture_dispatch
    )
    response = client.get(
        f"/api/v1/threads/{session['id']}/artifacts/{artifact['id']}"
    )

    if original_root_available:
        assert response.status_code == 200, response.text
        assert response.content == b"hello"
        assert [node["workspacePath"] for node in targets] == [session["workspacePath"]]
    else:
        assert response.status_code == 503
        assert response.json()["detail"]["reason"] == "placement-unavailable"
        assert targets == []


def test_unsnapshotted_artifact_on_an_offline_computer_reports_it(
    client, backlog_task
):
    app = client.app
    node = _register_node(
        app, "node_alice_gone", "machine-alice-gone",
        ["task-workspaces", "workspace-read-shared"],
    )
    session, artifact = _thread_with_unsnapshotted_artifact(app, backlog_task, node)
    app.state.registry.delete(node["id"])

    response = client.get(
        f"/api/v1/threads/{session['id']}/artifacts/{artifact['id']}"
    )

    assert response.status_code == 503
    assert response.json()["detail"]["reason"] == "computer-offline"
