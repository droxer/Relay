"""The legacy Thread response keeps its full record and event log."""

from __future__ import annotations

from tempfile import TemporaryDirectory

import pytest
from fastapi.testclient import TestClient

from relay.app import create_app
from relay.core.ids import new_database_id
from relay.persistence.events import relay_event
from relay.sessions.controller import SessionController
from test_session_title import _bootstrap, _create_session


@pytest.mark.parametrize("encoding", ["gzip", "identity"])
def test_full_thread_can_send_history_without_hydrating_it(monkeypatch, encoding) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        store = app.state.session_store
        run_id = new_database_id()
        log = 'Terminal output "東京"\nline two'
        SessionController(store).record_agent_started(session_id, {"runId": run_id, "agent": "claude"})
        for sequence in range(36):
            store.append_event(session_id, relay_event("agent.output", session_id, {
                "runId": run_id, "agent": "claude", "stream": "stdout",
                "sequence": sequence, "text": f"{sequence} {log}",
            }), hydrate_events=False)
        store.append_event(session_id, relay_event("agent.completed", session_id, {
            "runId": run_id, "agent": "claude", "status": "completed", "exitCode": 0, "agentLog": log,
        }), hydrate_events=False)
        # SQLite can hold legacy JSON numbers that the HTTP encoder maps to null.
        sqlite = store.engine.dialect.name == "sqlite"
        if sqlite:
            store.append_event(session_id, relay_event("agent.output", session_id, {
                "runId": run_id, "agent": "claude", "stream": "stdout", "text": "Legacy value",
                "extraValue": float("inf"),
            }), hydrate_events=False)
        expected = store.get_session(session_id)
        if sqlite:
            expected["events"][-1]["extraValue"] = None
        expected["execution"] = app.state.context.execution_lifecycle.status(expected)
        expected["artifactIndexStatus"] = store.artifact_index_status(session_id)

        def reject_full_read(_session_id):
            pytest.fail("Materialized the complete event log")

        scan_history = store.scan_session_history

        def append_then_scan(thread_id, **kwargs):
            store.append_event(thread_id, relay_event("agent.output", thread_id, {
                "runId": run_id, "agent": "claude", "stream": "stdout", "text": "Next version",
            }), hydrate_events=False)
            return scan_history(thread_id, **kwargs)

        monkeypatch.setattr(store, "get_session", reject_full_read)
        monkeypatch.setattr(store, "scan_session_history", append_then_scan)
        response = client.get(f"/api/v1/threads/{session_id}", headers={"Accept-Encoding": encoding})
        assert response.status_code == 200
        assert response.json() == expected
        assert response.json()["agentRuns"][0]["agentLog"] == log
        assert store.session_version(session_id) == expected["eventCount"] + 1
        assert response.headers.get("content-encoding") == ("gzip" if encoding == "gzip" else None)
        assert "accept-encoding" in response.headers["vary"].lower()


@pytest.mark.parametrize("encoding", ["gzip", "identity"])
def test_assignment_can_send_long_history_without_hydrating_it(monkeypatch, tmp_path, encoding) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    session_id = _create_session(client)
    store = app.state.session_store
    run_id = new_database_id()
    controller = SessionController(store)
    controller.record_agent_started(session_id, {"runId": run_id, "agent": "claude"})
    for sequence in range(36):
        store.append_event(session_id, relay_event("agent.output", session_id, {
            "runId": run_id, "agent": "claude", "stream": "stdout", "sequence": sequence, "text": "prior output",
        }), hydrate_events=False)
    store.append_event(session_id, relay_event("agent.completed", session_id, {
        "runId": run_id, "agent": "claude", "status": "completed", "exitCode": 0, "agentLog": "saved log",
    }), hydrate_events=False)
    get_session = store.get_session

    def reject_full_read(_session_id):
        pytest.fail("Materialized the complete event log")

    monkeypatch.setattr(store, "get_session", reject_full_read)
    response = client.post(f"/api/v1/threads/{session_id}/assignments", headers={"Accept-Encoding": encoding},
                           json={"assignments": [{"agent": "codex"}]})
    assert response.status_code == 200
    assert response.json() == get_session(session_id)
    assert response.json()["agentRuns"][0]["agentLog"] == "saved log"
    assert response.headers.get("content-encoding") == ("gzip" if encoding == "gzip" else None)
