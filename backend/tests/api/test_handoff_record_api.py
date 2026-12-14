"""The handoff record route: what a person may read, and what it never claims."""

from __future__ import annotations

import base64
import json

import pytest

import test_agent_model_api as model_api
from test_agent_model_api import _create_agent, _login_alice, _register_node
from store_fixtures import drain_artifact_indexing


@pytest.fixture
def env(monkeypatch):
    yield from model_api.env.__wrapped__(monkeypatch)


def _thread_with_record(app, client) -> str:
    _register_node(app, ["generated-files"])
    agent = _create_agent(client)
    _login_alice(client)
    started = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Keep a record", "assignments": [{"agentId": agent["id"]}]},
    )
    assert started.status_code == 202, started.text
    thread_id = started.json()["id"]
    [command] = app.state.registry.take_commands("node_a", "node_token")
    checkpoint = json.dumps(
        {"assignmentId": command["assignmentId"], "pending": ["Ship it"], "nextAction": "Run the suite"}
    ).encode()
    app.state.registry.handle_event(
        "node_a",
        {
            "type": "run.completed",
            "commandId": command["id"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": "codex",
            "exitCode": 0,
            "agentLog": "done",
            "generatedFiles": [
                {
                    "relativePath": f".relay/threads/{thread_id}/HANDOFF.md",
                    "contentBase64": base64.b64encode(b"# Handoff\nRun the suite").decode("ascii"),
                },
                {
                    "relativePath": f".relay/threads/{thread_id}/HANDOFF.json",
                    "contentBase64": base64.b64encode(checkpoint).decode("ascii"),
                },
            ],
        },
        "node_token",
    )
    drain_artifact_indexing(app.state.session_store)
    return thread_id


def test_owner_reads_the_recorded_snapshot(env) -> None:
    app, client = env
    thread_id = _thread_with_record(app, client)

    response = client.get(f"/api/v1/threads/{thread_id}/handoff-record")

    assert response.status_code == 200, response.text
    record = response.json()
    assert record["scope"] == "thread"
    assert record["recordsId"] == thread_id
    assert record["notes"]["status"] == "recorded"
    assert record["notes"]["content"].startswith("# Handoff")
    assert record["checkpoint"]["status"] == "recorded"
    assert record["checkpoint"]["claims"]["pending"] == ["Ship it"]
    assert record["live"] is None


def test_a_live_read_that_cannot_happen_is_reported_not_faked(env) -> None:
    app, client = env
    thread_id = _thread_with_record(app, client)

    response = client.get(f"/api/v1/threads/{thread_id}/handoff-record?source=live")

    assert response.status_code == 200, response.text
    record = response.json()
    # The registered Computer cannot serve shared workspace reads, so the live
    # read says so and carries no content; the snapshot stays what it is.
    assert record["live"]["status"] == "unsupported"
    assert record["live"]["notes"] is None
    assert record["live"]["checkpoint"] is None
    assert record["notes"]["status"] == "recorded"


def test_record_reads_require_the_owner_and_a_known_thread(env) -> None:
    app, client = env
    # Created while the bootstrap session is still the administrator's.
    assert (
        client.post(
            "/api/v1/admin/users",
            json={"userId": "bob", "username": "bob", "email": "bob@example.com", "password": "userpass"},
        ).status_code
        == 201
    )
    thread_id = _thread_with_record(app, client)

    assert client.get("/api/v1/threads/missing-thread/handoff-record").status_code == 404
    assert client.get(f"/api/v1/threads/{thread_id}/handoff-record?source=bogus").status_code == 400

    assert client.post("/api/v1/auth/logout").status_code == 200
    assert client.get(f"/api/v1/threads/{thread_id}/handoff-record").status_code == 401

    assert client.post("/api/v1/auth/login", json={"username": "bob", "password": "userpass"}).status_code == 200
    assert client.get(f"/api/v1/threads/{thread_id}/handoff-record").status_code == 403
