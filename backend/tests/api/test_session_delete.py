from __future__ import annotations

from automation_helpers import computer_for_automation

from automation_helpers import WEEKLY_TRIGGERS

from tempfile import TemporaryDirectory

import pytest

from fastapi.testclient import TestClient
from relay.app import create_app
from relay.persistence.events import relay_event, relay_task_event
from relay.persistence.listeners import thread_activity_key
from relay.sessions.controller import SessionController


def _bootstrap(client: TestClient) -> None:
    response = client.post("/api/v1/auth/bootstrap", json={
        "token": "admin_token",
        "username": "admin",
        "email": "admin@example.com", "password": "kestrel-vault-7719",
    })
    assert response.status_code == 200
    response = client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    assert response.status_code == 200


def _create_session(client: TestClient) -> str:
    response = client.post("/api/v1/threads", json={
        "taskGoal": "demo task",
        "assignments": [{"agent": "claude"}],
        "workspacePath": "/workspace",
    })
    assert response.status_code == 201
    return response.json()["id"]


def test_delete_endpoint_removes_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        session_id = _create_session(client)

        response = client.delete(f"/api/v1/threads/{session_id}")
        assert response.status_code == 204

        assert client.get(f"/api/v1/threads/{session_id}").status_code == 404
        remaining = client.get("/api/v1/threads").json()
        sessions = remaining["sessions"] if isinstance(remaining, dict) else remaining
        assert all(item["id"] != session_id for item in sessions)


def test_delete_requires_known_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)

        response = client.delete("/api/v1/threads/sess_unknown")
        assert response.status_code == 404


@pytest.mark.parametrize("already_completed", [False, True])
def test_stop_and_delete_persists_intent_until_execution_exits(monkeypatch, already_completed) -> None:
    from relay.core.ids import new_database_id

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        registry = app.state.registry
        registry.register({
            "sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
            "protocolVersion": 1, "supportedAgents": ["claude"], "status": "ready",
        })
        request = registry.daemon_store.create_run_request({
            "nodeId": "sbx_alice", "sessionId": session_id, "taskGoal": "work",
            "assignments": [{"executorKind": "claude"}], "state": {},
        })
        command = {
            "id": new_database_id(), "type": "run.start", "sessionId": session_id,
            "runId": new_database_id(), "agent": "claude", "taskGoal": "work",
            "_runRequestId": request["id"],
        }
        registry.daemon_store.update_run_request(request["id"], {
            "currentCommandId": command["id"], "currentRunId": command["runId"],
        })
        registry.daemon_store.enqueue_command("sbx_alice", command)
        registry.daemon_store.take_queued_commands("sbx_alice", lease_seconds=60)
        SessionController(app.state.session_store).record_agent_started(session_id, {
            "runId": command["runId"], "agent": "claude",
        })
        if already_completed:
            app.state.session_store.append_event(session_id, relay_event("session.completed", session_id, {"outcome": "done"}))

        response = client.delete(f"/api/v1/threads/{session_id}?stop=true")
        assert response.status_code == 202
        assert response.json()["deletionRequested"] is True
        assert response.json()["canDelete"] is False
        assert client.delete(f"/api/v1/threads/{session_id}?stop=true").status_code == 202
        session = client.get(f"/api/v1/threads/{session_id}").json()
        assert session["deletionRequestedAt"]
        assert len([e for e in session["events"] if e["type"] == "session.deletion_requested"]) == 1
        assert session["execution"]["phase"] == "stopping"
        assert registry.daemon_store.active_run_request_for_session_any_node(session_id)
        with pytest.raises(ValueError, match="deletion"):
            registry.daemon_store.create_run_request({
                "nodeId": "sbx_alice", "sessionId": session_id, "taskGoal": "new work",
                "assignments": [], "state": {},
            })

        # A replacement service instance resumes durable intent after a restart.
        from relay.execution.lifecycle import ExecutionLifecycleService
        service = ExecutionLifecycleService(registry, app.state.chat_store)
        registry.daemon_store.mark_command_failed("sbx_alice", {
            "type": "run.cancelled", "commandId": command["id"],
            "sessionId": session_id, "runId": command["runId"],
            "agent": "claude", "reason": "stopped",
        })
        service.tick()
        assert client.get(f"/api/v1/threads/{session_id}").status_code == 404


def test_execution_status_allows_deleting_a_thread_without_an_execution(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        response = client.get(f"/api/v1/threads/{session_id}/execution")
        assert response.status_code == 200
        assert response.json()["phase"] == "terminal"
        assert response.json()["canDelete"] is True


def test_delete_rejects_session_with_active_daemon_run_request(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        app.state.registry.daemon_store.register_node(
            {
                "id": "sbx_alice",
                "status": "ready",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        app.state.registry.daemon_store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": session_id,
                "taskGoal": "still finalizing",
                "assignments": [],
                "state": {},
            }
        )
        SessionController(app.state.registry.store).cancel_session(
            session_id, "stop requested"
        )

        response = client.delete(f"/api/v1/threads/{session_id}")

        assert response.status_code == 409
        assert response.json()["detail"] == "Session has a run in flight."
        assert client.get(f"/api/v1/threads/{session_id}").status_code == 200


def test_delete_removes_cancelled_session_with_orphaned_agent_run(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        SessionController(app.state.registry.store).record_agent_started(
            session_id,
            {"runId": "run_orphaned", "agent": "claude"},
        )
        cancelled = client.post(
            f"/api/v1/threads/{session_id}/cancellations",
            json={"reason": "stop clicked"},
        )
        assert cancelled.status_code == 202
        assert cancelled.json()["status"] == "cancelled"

        response = client.delete(f"/api/v1/threads/{session_id}")

        assert response.status_code == 204
        assert client.get(f"/api/v1/threads/{session_id}").status_code == 404


def test_delete_rejects_daemon_node_token(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        app.state.registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["claude"],
                "status": "ready",
            }
        )

        # A node token authenticates a daemon runtime, not a person; it must
        # not be able to permanently delete threads.
        anonymous = TestClient(app)
        response = anonymous.delete(
            f"/api/v1/threads/{session_id}",
            headers={"Authorization": "Bearer node_token"},
        )

        assert response.status_code == 401
        for method, path in (("DELETE", f"/api/v1/threads/{session_id}?stop=true"),
                             ("GET", f"/api/v1/threads/{session_id}/execution"),
                             ("POST", f"/api/v1/threads/{session_id}/execution/recovery")):
            assert anonymous.request(method, path, headers={"Authorization": "Bearer node_token"}).status_code == 401
        assert client.get(f"/api/v1/threads/{session_id}").status_code == 200


def test_delete_clears_chat_conversation_binding(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        conversation = {"provider": "telegram", "conversationId": "conv_1"}
        app.state.chat_store.set_conversation_session(conversation, session_id, "admin")
        assert (
            app.state.chat_store.get_conversation_session(conversation)["sessionId"]
            == session_id
        )

        response = client.delete(f"/api/v1/threads/{session_id}")

        assert response.status_code == 204
        assert app.state.chat_store.get_conversation_session(conversation) is None


@pytest.mark.parametrize("mode", ["immediate", "stop", "deferred"])
def test_delete_thread_preserves_tasks_and_automation_runs(monkeypatch, mode) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        tasks = client.app.state.task_store
        sessions = client.app.state.session_store

        def finished_thread() -> str:
            session = sessions.create_session({
                "workspacePath": root, "taskGoal": "Run",
                "participants": ["human", "codex"], "ownerUserId": client.app.state.auth_store.resolve_user_id("admin"),
            })
            sessions.append_event(session["id"], relay_event(
                "session.completed", session["id"], {"outcome": "Done"}))
            return session["id"]

        solo = client.post("/api/v1/tasks", json={"title": "Solo task"}).json()
        shared = client.post("/api/v1/tasks", json={"title": "Two rounds"}).json()
        routine = client.post("/api/v1/tasks", json={"computerId": computer_for_automation(client),
            "title": "Nightly", "isRoutine": True,
            "routineState": "paused", "routineTriggers": WEEKLY_TRIGGERS,
        }).json()
        tasks.update_task(routine["id"], {"routineState": "active", "assignedAgent": "codex", "assignedAgentId": "agent_test"})
        occurrence = tasks.create_triggered_occurrence(routine["id"], run_date="2026-10-12", trigger_kind="manual", depth=0, context="")

        thread = finished_thread()
        other_round = finished_thread()
        tasks.link_session(solo["id"], thread)
        tasks.link_session(shared["id"], thread)
        tasks.link_session(shared["id"], other_round)
        tasks.link_session(occurrence["id"], thread)
        tasks.link_session(routine["id"], thread)

        tasks.append_event(solo["id"], relay_task_event("task.status", solo["id"], {"status": "done"}))
        tasks.append_event(shared["id"], relay_task_event("task.status", shared["id"], {
            "status": "blocked", "reason": "Build failed",
            "attention": {"sessionId": thread, "source": "execution", "code": "agent_exit_failed"},
        }))
        before = {task["id"]: tasks.get_task(task["id"]) for task in (solo, shared, routine, occurrence)}
        if mode == "deferred":
            # Resume a durable deletion request through the background lifecycle.
            sessions.append_event(thread, relay_event(
                "session.deletion_requested", thread,
                {"requestedBy": before[solo["id"]]["ownerUserId"]},
            ))
            client.app.state.execution_lifecycle.tick()
        else:
            response = client.delete(f"/api/v1/threads/{thread}", params={"stop": str(mode == "stop").lower()})
            assert response.status_code == 204

        assert client.get(f"/api/v1/threads/{thread}").status_code == 404
        summaries = {item["id"]: item for item in client.get("/api/v1/tasks?view=summary").json()["tasks"]}
        # Even a task or automation run with no remaining threads survives.
        for task_id, previous in before.items():
            response = client.get(f"/api/v1/tasks/{task_id}")
            assert response.status_code == 200
            preserved = response.json()
            assert preserved["linkedSessionIds"] == [
                linked for linked in previous["linkedSessionIds"] if linked != thread
            ]
            for field in ("status", "routineState", "routineId", "assignedAgentId", "deletedAt"):
                assert preserved.get(field) == previous.get(field)
            assert [e["type"] for e in preserved["events"][len(previous["events"]):]] == [
                "task.session_unlinked", "task.activity",
            ]
            record = client.get(f"/api/v1/tasks/{task_id}?view=record").json()
            for projection in (record, summaries[task_id]):
                for field in ("status", "workflowStage", "linkedSessionIds", "attention", "finishedAt"):
                    assert projection.get(field) == preserved.get(field)
            if not previous.get("isRoutine"):
                run = client.get(f"/api/v1/tasks/{task_id}/runs").json()["runs"][0]
                assert run["status"] == previous["status"]
                assert run["sessionIds"] == preserved["linkedSessionIds"]
        # A task with another round only loses the link.
        remaining = client.get(f"/api/v1/tasks/{shared['id']}").json()
        assert remaining["linkedSessionIds"] == [other_round]
        assert remaining["attention"]["summary"] == "Build failed"
        assert "sessionId" not in remaining["attention"]
        assert next(e for e in remaining["events"] if e["type"] == "task.status")["attention"]["sessionId"] == thread
        # The automation outlives any one of its runs.
        automation = client.get(f"/api/v1/tasks/{routine['id']}").json()
        assert thread not in automation["linkedSessionIds"]
        assert client.get(f"/api/v1/threads/{other_round}").status_code == 200


@pytest.mark.parametrize("stop", [False, True])
@pytest.mark.parametrize("dependency", ["run", "continuation", "wait"])
def test_delete_refuses_thread_still_needed_by_task(monkeypatch, tmp_path, stop, dependency):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    tasks = app.state.task_store
    task_id = client.post("/api/v1/tasks", json={"title": "Work in progress"}).json()["id"]
    thread = _create_session(client)
    history = _create_session(client)
    tasks.link_session(task_id, thread)
    tasks.link_session(task_id, history)
    daemon = app.state.registry.daemon_store
    if dependency == "run":
        tasks.append_event(task_id, relay_task_event("task.status", task_id, {"status": "running"}))
        app.state.registry.register({
            "sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
            "protocolVersion": 1, "supportedAgents": ["claude"], "status": "ready",
        })
        request = daemon.create_run_request({
            "nodeId": "sbx_alice", "sessionId": thread, "taskId": task_id,
            "taskGoal": "work", "assignments": [{"executorKind": "claude"}], "state": {},
        })
    elif dependency == "continuation":
        tasks.append_event(task_id, relay_task_event("task.status", task_id, {"status": "assigned"}))
        tasks.append_event(task_id, relay_task_event("task.round", task_id, {
            "roundResult": {"status": "continue"}, "continuationSessionId": thread,
        }))
    else:
        tasks.append_event(task_id, relay_task_event("task.status", task_id, {
            "status": "waiting_for_human", "sessionId": thread, "reason": "Choose a port",
        }))

    # A historical link is deletable even when the same Task is active elsewhere.
    params = {"stop": str(stop).lower()}
    before = tasks.get_task(task_id)
    notifier = app.state.context.control_plane_notifier
    key = thread_activity_key(before["ownerUserId"])
    with notifier.observe(key) as version:
        assert client.delete(f"/api/v1/threads/{history}", params=params).status_code == 204
        assert notifier.version(key) > version
    retained = tasks.get_task(task_id)
    assert retained["status"] == before["status"]
    assert retained["linkedSessionIds"] == [thread]
    original = app.state.session_store.get_session(thread)
    response = client.delete(f"/api/v1/threads/{thread}", params=params)
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "thread_required_by_task"
    assert app.state.session_store.get_session(thread) == original
    assert tasks.get_task(task_id) == retained
    if dependency == "run":
        assert daemon.active_run_request_for_session_any_node(thread)["id"] == request["id"]


def test_deletion_recovery_releases_an_older_request_that_would_strand_a_task(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    thread = _create_session(client)
    sessions = app.state.session_store
    tasks = app.state.task_store
    task = client.post("/api/v1/tasks", json={"title": "Needs approval"}).json()
    tasks.link_session(task["id"], thread)
    before = tasks.append_event(task["id"], relay_task_event("task.status", task["id"], {
        "status": "waiting_for_human", "sessionId": thread, "reason": "Approve?",
    }))
    sessions.append_event(thread, relay_event("session.deletion_requested", thread, {
        "requestedBy": before["ownerUserId"],
    }))

    app.state.execution_lifecycle.tick()
    app.state.execution_lifecycle.tick()

    restored = sessions.get_session(thread)
    assert not restored.get("deletionRequestedAt")
    assert not restored.get("deletionRequestedBy")
    assert restored["events"][-1]["type"] == "session.deletion_rejected"
    assert sessions.list_pending_deletion_ids() == []
    assert tasks.get_task(task["id"]) == before
    tasks.update_task(task["id"], {"status": "done"})
    assert client.delete(f"/api/v1/threads/{thread}?stop=true").status_code == 204
    assert tasks.get_task(task["id"])["status"] == "done"
