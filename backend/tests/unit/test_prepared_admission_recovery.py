"""Recovery must not settle a follow-up while admission reopens its Thread."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from relay.collaboration.models import COLLABORATION_ADMISSION_EXPIRED_ERROR, COLLABORATION_MANIFEST_STATE_KEY
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.sessions.controller import SessionController
from store_fixtures import make_auth_store, make_daemon_store, make_session_store
from user_ids import user_id


@pytest.fixture
def registry(tmp_path):
    sessions = make_session_store(str(tmp_path))
    daemons = make_daemon_store(str(tmp_path))
    make_auth_store(str(tmp_path)).ensure_user("alice")
    registry = DaemonNodeRegistry(sessions, daemons)
    registry.register({
        "sandboxId": "node", "userId": user_id("alice"), "token": "node-token",
        "workspacePath": "/workspace", "status": "ready",
        "supportedAgents": ["codex"], "protocolVersion": 1,
        "capabilities": ["workspace-scope", "thread-workspaces"],
    }, "ui-token")
    return registry


def test_prepared_recovery_waits_for_followup_admission(registry):
    sessions = registry.store
    daemons = registry.daemon_store
    session = sessions.create_session({"workspacePath": "/workspace", "taskGoal": "First turn"})
    controller = SessionController(sessions)
    controller.complete_session(session["id"], "First turn finished")
    entered = Event()

    def recover(request):
        entered.set()
        registry._recover_prepared_request(request)

    with ThreadPoolExecutor(max_workers=1) as executor:
        with registry.dispatch_lock, registry.dispatch_scope(["node"]):
            request = registry.prepare_run_request(
                "node", session["id"], "Follow up",
                [{"executorKind": "codex", "mode": "action"}], {},
            )
            pending = executor.submit(recover, request)
            assert entered.wait(timeout=5)
            # The previous turn is still terminal until admission records the
            # new user contribution. Recovery must wait for that mutation.
            with pytest.raises(TimeoutError):
                pending.result(timeout=0.1)
            controller.record_user_message(session["id"], "Follow up")
            controller.continue_session(session["id"])
            registry.activate_run_request(request["id"])
        pending.result(timeout=5)

    current = daemons.get_run_request(request["id"])
    assert current["status"] == "running"
    assert current["currentCommandId"]
    assert len(registry.take_commands("node", "node-token")) == 1


def test_abandoned_followup_expires_without_inheriting_previous_success(registry, monkeypatch):
    sid = registry.store.create_session({"workspacePath": "/workspace", "taskGoal": "First turn"})["id"]
    controller = SessionController(registry.store)
    controller.record_collaboration_round_started(sid, {"collaborationId": "col", "roundId": "first"})
    controller.complete_session(sid, "Finished")
    request = registry.prepare_run_request(
        "node", sid, "Follow up", [{"executorKind": "codex", "mode": "action"}],
        {COLLABORATION_MANIFEST_STATE_KEY: {"collaborationId": "col", "roundId": "second"}},
    )
    registry._recover_prepared_request(request)
    assert registry.daemon_store.get_run_request(request["id"])["status"] == "prepared"
    monkeypatch.setattr("relay.daemon_registry.config.PREPARED_ADMISSION_LEASE_SECONDS", 0)
    registry._recover_prepared_request(request)
    expired = registry.daemon_store.get_run_request(request["id"])
    assert expired["status"] == "failed"
    assert expired["error"] == COLLABORATION_ADMISSION_EXPIRED_ERROR
    assert registry.store.session_status(sid) == "completed"
    assert registry.take_commands("node", "node-token") == []


def test_recovery_respects_cancellation_of_the_prepared_round(registry):
    sid = registry.store.create_session({"workspacePath": "/workspace", "taskGoal": "Work"})["id"]
    manifest = {"collaborationId": "col", "roundId": "current"}
    request = registry.prepare_run_request(
        "node", sid, "Work", [{"executorKind": "codex", "mode": "action"}],
        {COLLABORATION_MANIFEST_STATE_KEY: manifest},
    )
    controller = SessionController(registry.store)
    controller.record_collaboration_round_started(sid, manifest)
    controller.cancel_session(sid)
    registry._recover_prepared_request(request)
    assert registry.daemon_store.get_run_request(request["id"])["status"] == "cancelled"
    assert registry.take_commands("node", "node-token") == []


def test_expiry_rechecks_for_a_round_committed_after_the_initial_read(registry, monkeypatch):
    sessions = registry.store
    sid = sessions.create_session({"workspacePath": "/workspace", "taskGoal": "First turn"})["id"]
    controller = SessionController(sessions)
    controller.complete_session(sid, "Finished")
    manifest = {"collaborationId": "col", "roundId": "next"}
    request = registry.prepare_run_request(
        "node", sid, "Follow up", [{"executorKind": "codex", "mode": "action"}],
        {COLLABORATION_MANIFEST_STATE_KEY: manifest},
    )
    read = sessions.get_session_header

    def read_before_commit(session_id):
        snapshot = read(session_id)
        monkeypatch.setattr(sessions, "get_session_header", read)
        with sessions.mutation_scope(sid):
            controller.record_user_message(sid, "Follow up")
            controller.continue_session(sid)
            controller.record_collaboration_round_started(sid, manifest)
        return snapshot

    monkeypatch.setattr("relay.daemon_registry.config.PREPARED_ADMISSION_LEASE_SECONDS", 0)
    monkeypatch.setattr(sessions, "get_session_header", read_before_commit)
    registry._recover_prepared_request(request)
    registry._recover_prepared_request(request)
    assert registry.daemon_store.get_run_request(request["id"])["status"] == "running"
    assert len(registry.take_commands("node", "node-token")) == 1
