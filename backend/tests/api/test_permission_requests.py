"""A live run's permission prompt reaches a person, and their answer reaches the run.

The daemon reports a prompt as `run.permission_requested` and polls for the
answer; only a person (never the node token) answers it, and a prompt whose
run ends first closes as expired so the daemon stops waiting.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient

from relay.app import create_app
from relay.core.ids import new_database_id
from relay.persistence.events import relay_event
from relay.sessions.controller import SessionController

NODE_AUTH = {"Authorization": "Bearer node_token"}
REQUEST_ID = "perm_0123456789abcdef"


def _bootstrap(client: TestClient) -> None:
    response = client.post("/api/v1/auth/bootstrap", json={
        "token": "admin_token",
        "username": "admin",
        "email": "admin@example.com", "password": "kestrel-vault-7719",
    })
    assert response.status_code == 200
    assert client.post("/api/v1/auth/login", json={
        "username": "admin", "password": "kestrel-vault-7719",
    }).status_code == 200


def _create_session(client: TestClient) -> str:
    response = client.post("/api/v1/threads", json={
        "taskGoal": "demo task",
        "assignments": [{"agent": "claude"}],
        "workspacePath": "/workspace",
    })
    assert response.status_code == 201
    return response.json()["id"]


def _dispatched_run(
    app, session_id: str, agent: str = "claude", *, ui_token: str | None = None,
    **command_fields: object,
) -> dict:
    registry = app.state.registry
    owner = app.state.session_store.get_session_header(session_id)["ownerUserId"]
    registry.register({
        "sandboxId": "sbx_alice", "userId": owner, "token": "node_token",
        "protocolVersion": 1, "supportedAgents": [agent], "status": "ready",
    }, ui_token=ui_token)
    request = registry.daemon_store.create_run_request({
        "nodeId": "sbx_alice", "sessionId": session_id, "taskGoal": "work",
        "assignments": [{"executorKind": agent}], "state": {},
    })
    command = {
        "id": new_database_id(), "type": "run.start", "sessionId": session_id,
        "runId": new_database_id(), "agent": agent, "taskGoal": "work",
        "_runRequestId": request["id"], **command_fields,
    }
    registry.daemon_store.update_run_request(request["id"], {
        "currentCommandId": command["id"], "currentRunId": command["runId"],
    })
    registry.daemon_store.enqueue_command("sbx_alice", command)
    registry.daemon_store.take_queued_commands("sbx_alice", lease_seconds=60)
    SessionController(app.state.session_store).record_agent_started(session_id, {
        "runId": command["runId"], "agent": agent,
    })
    return command


def _ask(client: TestClient, command: dict, **request: object) -> None:
    response = client.post(
        "/api/v1/daemon-nodes/sbx_alice/events",
        json={
            "type": "run.permission_requested",
            "commandId": command["id"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": command["agent"],
            "request": {
                "id": REQUEST_ID,
                "toolName": "Bash",
                "input": '{"command":"rm -rf build"}',
                "toolUseId": "toolu_1",
                **request,
            },
        },
        headers=NODE_AUTH,
    )
    assert response.status_code == 200, response.text


def _poll(client: TestClient, session_id: str, request_id: str = REQUEST_ID):
    return client.get(
        f"/api/v1/daemon-nodes/sbx_alice/permission-requests/{request_id}",
        params={"sessionId": session_id},
        headers=NODE_AUTH,
    )


def _answer(client: TestClient, session_id: str, **body: object):
    return client.post(
        f"/api/v1/threads/{session_id}/permission-requests/{REQUEST_ID}", json=body,
    )


def test_a_prompt_waits_on_the_thread_until_a_person_allows_it(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)

        _ask(client, command)
        _ask(client, command)  # a retried post does not open a second prompt

        thread = client.get(f"/api/v1/threads/{session_id}").json()
        [prompt] = thread["permissionRequests"]
        assert prompt["id"] == REQUEST_ID
        assert prompt["toolName"] == "Bash"
        assert prompt["runId"] == command["runId"]
        assert prompt["input"] == '{"command":"rm -rf build"}'
        def reject_snapshot(*args, **kwargs):
            raise AssertionError("Permission polling should read only prompts and decisions")

        with monkeypatch.context() as scoped:
            scoped.setattr(app.state.session_store, "get_session_header", reject_snapshot)
            assert _poll(client, session_id).json() == {"status": "pending"}

        answered = _answer(client, session_id, decision="allow")
        assert answered.status_code == 200, answered.text
        assert not answered.json().get("permissionRequests")
        [decision] = answered.json()["permissionDecisions"]
        assert decision["decision"] == "allow"
        assert decision["decidedBy"]
        assert answered.json()["execution"]["permissionMode"] == "ask"
        assert _poll(client, session_id).json() == {"status": "allow"}

        assert _answer(client, session_id, decision="deny").status_code == 409
        assert _poll(client, session_id).json() == {"status": "allow"}


def test_a_denial_carries_the_persons_note_to_the_daemon(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        _ask(client, _dispatched_run(app, session_id))

        assert _answer(client, session_id, decision="maybe").status_code == 400
        response = _answer(
            client, session_id, decision="deny", note="Use a scratch directory instead.",
        )
        assert response.status_code == 200
        assert _poll(client, session_id).json() == {
            "status": "deny", "note": "Use a scratch directory instead.",
        }


def test_a_prompt_expires_when_its_run_ends_first(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command)

        app.state.session_store.append_event(session_id, relay_event(
            "agent.completed", session_id, {
                "runId": command["runId"], "agent": "claude", "status": "cancelled",
                "exitCode": 130, "agentLog": "",
            },
        ))

        thread = client.get(f"/api/v1/threads/{session_id}").json()
        assert not thread.get("permissionRequests")
        assert _poll(client, session_id).json() == {"status": "expired"}
        assert _answer(client, session_id, decision="allow").status_code == 409


def test_only_the_asking_computer_may_poll_and_the_node_token_cannot_answer(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        _ask(client, _dispatched_run(app, session_id, ui_token="legacy_ui_token"))
        bob = client.post("/api/v1/admin/accounts", json={
            "username": "bob", "email": "bob@example.com", "password": "kestrel-vault-8820", "role": "user",
        })
        assert bob.status_code == 201
        app.state.registry.register({
            "sandboxId": "sbx_bob", "userId": bob.json()["account"]["userId"], "token": "bob_token",
            "protocolVersion": 1, "supportedAgents": ["claude"], "status": "ready",
        })

        foreign = client.get(
            f"/api/v1/daemon-nodes/sbx_bob/permission-requests/{REQUEST_ID}",
            params={"sessionId": session_id},
            headers={"Authorization": "Bearer bob_token"},
        )
        assert foreign.status_code == 404
        wrong_token = client.get(
            f"/api/v1/daemon-nodes/sbx_alice/permission-requests/{REQUEST_ID}",
            params={"sessionId": session_id},
            headers={"Authorization": "Bearer bob_token"},
        )
        assert wrong_token.status_code == 401
        assert _poll(client, session_id, "perm_ffffffffffffffff").status_code == 404

        anonymous = TestClient(app)
        for headers in (NODE_AUTH, {"Authorization": "Bearer legacy_ui_token"}):
            answered = anonymous.post(
                f"/api/v1/threads/{session_id}/permission-requests/{REQUEST_ID}",
                json={"decision": "allow"},
                headers=headers,
            )
            assert answered.status_code == 401
            assert _poll(client, session_id).json() == {"status": "pending"}


def test_a_malformed_prompt_is_refused(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        response = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.permission_requested",
                "commandId": command["id"],
                "sessionId": session_id,
                "runId": command["runId"],
                "agent": "claude",
                "request": {"id": "../etc", "toolName": "Bash", "input": "{}"},
            },
            headers=NODE_AUTH,
        )
        assert response.status_code == 400


QUESTIONS = [
    {"id": "db", "text": "Which database?", "options": [{"label": "Postgres", "description": "shared"}, {"label": "SQLite"}]},
    {"id": "name", "text": "Service name?", "options": [], "multiSelect": True},
]


def test_a_question_prompt_carries_the_persons_answers_to_the_daemon(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command, toolName="AskUserQuestion", questions=QUESTIONS)

        [prompt] = client.get(f"/api/v1/threads/{session_id}").json()["permissionRequests"]
        assert prompt["questions"] == QUESTIONS

        # Every question needs an answer, one each unless it allows several.
        assert _answer(client, session_id, decision="allow").status_code == 400
        assert _answer(client, session_id, decision="allow", answers={"db": ["SQLite"]}).status_code == 400
        assert _answer(
            client, session_id, decision="allow", answers={"db": ["SQLite", "Postgres"], "name": ["relay"]},
        ).status_code == 400
        answered = _answer(
            client, session_id, decision="allow", answers={"db": "SQLite", "name": ["relay", " api "]},
        )
        assert answered.status_code == 200, answered.text
        [decision] = answered.json()["permissionDecisions"]
        assert decision["answers"] == {"db": ["SQLite"], "name": ["relay", "api"]}
        assert _poll(client, session_id).json() == {
            "status": "allow", "answers": {"db": ["SQLite"], "name": ["relay", "api"]},
        }


def test_a_skipped_question_and_a_plain_prompt_take_no_answers(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command, toolName="AskUserQuestion", questions=QUESTIONS)
        assert _answer(client, session_id, decision="deny").status_code == 200
        assert _poll(client, session_id).json() == {"status": "deny"}


def test_a_plain_prompt_ignores_answers(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        _ask(client, _dispatched_run(app, session_id))
        allowed = _answer(client, session_id, decision="allow", answers={"db": ["x"]})
        assert allowed.status_code == 200
        assert "answers" not in allowed.json()["permissionDecisions"][0]


def test_the_daemon_may_withdraw_its_own_prompt(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command)

        withdraw = {
            "type": "run.permission_withdrawn",
            "commandId": command["id"],
            "sessionId": session_id,
            "runId": command["runId"],
            "agent": "claude",
            "requestId": REQUEST_ID,
            "reason": "No one answered within 30 minutes.",
        }
        response = client.post("/api/v1/daemon-nodes/sbx_alice/events", json=withdraw, headers=NODE_AUTH)
        assert response.status_code == 200, response.text
        thread = client.get(f"/api/v1/threads/{session_id}").json()
        assert not thread.get("permissionRequests")
        [decision] = thread["permissionDecisions"]
        assert decision["decision"] == "expired"
        assert decision["note"] == "No one answered within 30 minutes."
        assert "decidedBy" not in decision
        assert _poll(client, session_id).json() == {
            "status": "expired", "note": "No one answered within 30 minutes.",
        }
        # Withdrawing again, or an unknown prompt, changes nothing.
        assert client.post("/api/v1/daemon-nodes/sbx_alice/events", json=withdraw, headers=NODE_AUTH).status_code == 200
        assert len(client.get(f"/api/v1/threads/{session_id}").json()["permissionDecisions"]) == 1
        malformed = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events", json={**withdraw, "requestId": "nope"}, headers=NODE_AUTH,
        )
        assert malformed.status_code == 400


def test_a_prompt_notifies_the_threads_owner_once(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        from loguru import logger
        messages = []
        sink = logger.add(lambda message: messages.append(message.record), level="INFO")
        try:
            _ask(client, command)
            _ask(client, command)  # the retried post is not news
        finally:
            logger.remove(sink)
        assert len([m for m in messages if m['message'] == 'Run asked for permission']) == 1

        inbox = client.get("/api/v1/notifications").json()
        prompts = [item for item in inbox["notifications"] if item["kind"] == "permission_requested"]
        assert len(prompts) == 1
        assert prompts[0]["data"]["sessionId"] == session_id
        assert prompts[0]["data"]["requestId"] == REQUEST_ID
        assert prompts[0]["data"]["toolName"] == "Bash"
        assert prompts[0]["data"]["question"] is False
        assert "permission_requested" in client.get("/api/v1/notifications/preferences").json()["kinds"]


def _thread(client: TestClient, session_id: str) -> dict:
    return client.get(f"/api/v1/threads/{session_id}").json()


def _prompt_notices(client: TestClient) -> list[dict]:
    inbox = client.get("/api/v1/notifications").json()
    return [item for item in inbox["notifications"] if item["kind"] == "permission_requested"]


def test_compact_permissions_skip_full_transcript(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command)
        base = f"/api/v1/threads/{session_id}"
        monkeypatch.setattr(app.state.session_store, "get_session", lambda *_: pytest.fail("full transcript"))
        answered = client.post(f"{base}/permission-requests/{REQUEST_ID}?view=compact", json={"decision": "allow"})
        later = "perm_2222222222222222"
        _ask(client, command, id=later)
        switched = client.put(f"{base}/permission-mode?view=compact", json={"mode": "yolo"})
        for response in (answered, switched):
            assert response.status_code == 200, response.text
            snapshot = response.json()
            assert snapshot["eventStart"] + len(snapshot["events"]) == snapshot["eventCount"]
            assert snapshot["execution"]
        assert switched.json()["permissionMode"] == "yolo"
        assert switched.json()["events"][-1]["type"] == "agent.permission_resolved"
        assert _poll(client, session_id).json() == {"status": "allow"}


@pytest.mark.parametrize("agent", ["claude", "codex", "opencode", "pi"])
def test_thread_owner_switches_mode_inside_a_run(monkeypatch, agent) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id, agent)
        endpoint = f"/api/v1/threads/{session_id}/permission-mode"
        question = "perm_1111111111111111"
        later = "perm_2222222222222222"
        resumed = "perm_3333333333333333"

        assert _thread(client, session_id)["execution"]["permissionMode"] == "ask"
        _ask(client, command)
        _ask(client, command, id=question, toolName="Question", questions=QUESTIONS)
        assert _poll(client, session_id).json() == {"status": "pending"}
        switched = client.put(endpoint, json={"mode": "yolo"})
        assert switched.status_code == 200, switched.text
        assert switched.json()["permissionMode"] == "yolo"
        assert _poll(client, session_id).json() == {"status": "allow"}
        assert _poll(client, session_id, question).json() == {"status": "pending"}

        _ask(client, command, id=later)
        _ask(client, command, id=later)
        assert _poll(client, session_id, later).json() == {"status": "allow"}
        assert {notice["data"]["requestId"] for notice in _prompt_notices(client)} == {REQUEST_ID, question}
        thread = _thread(client, session_id)
        [mode_event] = [item for item in thread["events"] if item["type"] == "session.permission_mode"]
        assert mode_event["actorUserId"] == thread["ownerUserId"]
        decisions = [item for item in thread["events"] if item["type"] == "agent.permission_resolved"]
        assert [(item["requestId"], item["permissionMode"]) for item in decisions] == [
            (REQUEST_ID, "yolo"), (later, "yolo"),
        ]
        assert decisions[0]["actorUserId"] == thread["ownerUserId"]
        assert client.put(endpoint, json={"mode": "yolo"}).json()["events"] == thread["events"]

        assert client.put(endpoint, json={"mode": "ask"}).status_code == 200
        _ask(client, command, id=resumed)
        assert _poll(client, session_id, resumed).json() == {"status": "pending"}
        assert _poll(client, session_id, later).json() == {"status": "allow"}
        [summary] = client.get("/api/v1/threads?view=summary").json()["sessions"]
        assert summary["permissionMode"] == "ask"
        assert summary["execution"]["permissionMode"] == "ask"


def test_thread_ask_overrides_the_inherited_task_yolo_and_requires_its_owner(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id, _permissionMode="yolo")
        endpoint = f"/api/v1/threads/{session_id}/permission-mode"
        thread = _thread(client, session_id)
        assert "permissionMode" not in thread
        assert thread["execution"]["permissionMode"] == "yolo"
        assert TestClient(app).put(endpoint, json={"mode": "ask"}, headers=NODE_AUTH).status_code == 401
        assert client.post("/api/v1/admin/accounts", json={
            "username": "alice", "email": "alice@example.com", "password": "kestrel-vault-8820", "role": "user",
        }).status_code == 201
        other = TestClient(app)
        assert other.post("/api/v1/auth/login", json={
            "username": "alice", "password": "kestrel-vault-8820",
        }).status_code == 200
        assert other.put(endpoint, json={"mode": "ask"}).status_code == 403
        assert client.put(endpoint, json={"mode": "trusted"}).status_code == 400

        _ask(client, command)
        assert _poll(client, session_id).json() == {"status": "allow"}
        assert client.put(endpoint, json={"mode": "ask"}).json()["permissionMode"] == "ask"
        next_request = "perm_4444444444444444"
        _ask(client, command, id=next_request)
        assert _poll(client, session_id, next_request).json() == {"status": "pending"}


def test_thread_mode_and_pending_approvals_commit_together(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app, raise_server_exceptions=False)
        _bootstrap(client)
        session_id = _create_session(client)
        _ask(client, _dispatched_run(app, session_id))
        endpoint = f"/api/v1/threads/{session_id}/permission-mode"
        append_event = app.state.session_store.append_event

        def fail_resolution(session_id, event, **kwargs):
            if event["type"] == "agent.permission_resolved":
                raise RuntimeError("interrupted automatic approval write")
            return append_event(session_id, event, **kwargs)

        with monkeypatch.context() as failure:
            failure.setattr(app.state.session_store, "append_event", fail_resolution)
            assert client.put(endpoint, json={"mode": "yolo"}).status_code == 500
        assert "permissionMode" not in _thread(client, session_id)
        assert _poll(client, session_id).json() == {"status": "pending"}
        assert client.put(endpoint, json={"mode": "yolo"}).json()["permissionMode"] == "yolo"
        assert _poll(client, session_id).json() == {"status": "allow"}


def test_always_allow_answers_later_prompts_for_that_tool_in_the_thread(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command)

        answered = _answer(client, session_id, decision="allow", always=True)
        assert answered.status_code == 200, answered.text
        [decision] = answered.json()["permissionDecisions"]
        assert decision["decision"] == "allow"
        assert decision["always"] is True
        assert _poll(client, session_id).json() == {"status": "allow"}

        later = "perm_fedcba9876543210"
        _ask(client, command, id=later)
        thread = _thread(client, session_id)
        assert not thread.get("permissionRequests")
        assert _poll(client, session_id, later).json() == {"status": "allow"}
        session = app.state.session_store.get_session(session_id)
        granted = session["permissionDecisions"][-1]
        assert granted["requestId"] == later
        assert granted["grant"] is True
        assert "decidedBy" not in granted
        assert session["permissionGrants"] == [
            {"agent": "claude", "toolName": "Bash", "grantedAt": decision["resolvedAt"], "grantedBy": decision["decidedBy"]},
        ]
        # Answered in advance, so the person is not called for it.
        assert [item["data"]["requestId"] for item in _prompt_notices(client)] == [REQUEST_ID]


def test_always_allow_retries_a_failed_automatic_resolution(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app, raise_server_exceptions=False)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command)
        assert _answer(client, session_id, decision="allow", always=True).status_code == 200

        later = "perm_fedcba9876543210"
        append_event = app.state.session_store.append_event

        def fail_resolution(session_id, event, **kwargs):
            if event["type"] == "agent.permission_resolved":
                raise RuntimeError("interrupted automatic approval write")
            return append_event(session_id, event, **kwargs)

        with monkeypatch.context() as failure:
            failure.setattr(app.state.session_store, "append_event", fail_resolution)
            response = client.post(
                "/api/v1/daemon-nodes/sbx_alice/events",
                json={
                    "type": "run.permission_requested",
                    "commandId": command["id"],
                    "sessionId": session_id,
                    "runId": command["runId"],
                    "agent": "claude",
                    "request": {
                        "id": later, "toolName": "Bash", "input": "{}", "toolUseId": "toolu_1",
                    },
                },
                headers=NODE_AUTH,
            )
        assert response.status_code == 500
        assert _poll(client, session_id, later).json() == {"status": "pending"}

        _ask(client, command, id=later, input="{}")
        assert _poll(client, session_id, later).json() == {"status": "allow"}
        # A further delivery stays closed and produces no additional decision.
        _ask(client, command, id=later, input="{}")
        thread = _thread(client, session_id)
        assert not thread.get("permissionRequests")
        decisions = [item for item in thread["permissionDecisions"] if item["requestId"] == later]
        assert len(decisions) == 1
        assert decisions[0]["grant"] is True
        assert [item["data"]["requestId"] for item in _prompt_notices(client)] == [REQUEST_ID]


def test_always_allow_covers_only_its_tool(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command)
        assert _answer(client, session_id, decision="allow", always=True).status_code == 200

        other = "perm_00000000aaaaaaaa"
        _ask(client, command, id=other, toolName="Write", input='{"file_path":"a.txt"}')
        [prompt] = _thread(client, session_id)["permissionRequests"]
        assert prompt["id"] == other
        assert _poll(client, session_id, other).json() == {"status": "pending"}

        # A question is never answered in advance, even for a granted name.
        question = "perm_00000000bbbbbbbb"
        _ask(client, command, id=question, toolName="Bash", questions=QUESTIONS)
        assert _poll(client, session_id, question).json() == {"status": "pending"}


def test_always_is_only_an_allow_of_an_approval(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command, toolName="AskUserQuestion", questions=QUESTIONS)

        assert _answer(client, session_id, decision="deny", always=True).status_code == 400
        assert _answer(client, session_id, decision="allow", always="yes").status_code == 400
        refused = _answer(
            client, session_id, decision="allow", always=True,
            answers={"db": "SQLite", "name": ["relay"]},
        )
        assert refused.status_code == 400
        assert _poll(client, session_id).json() == {"status": "pending"}
        assert not app.state.session_store.get_session(session_id).get("permissionGrants")


def test_always_allow_also_answers_the_same_tools_prompts_already_waiting(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        waiting, other = "perm_1111111111111111", "perm_2222222222222222"
        _ask(client, command)
        _ask(client, command, id=waiting)
        _ask(client, command, id=other, toolName="Write")

        store = app.state.session_store
        reads = []
        original = store.get_session

        def read(thread_id):
            reads.append(thread_id)
            return original(thread_id)

        with monkeypatch.context() as guard:
            guard.setattr(store, "get_session", read)
            response = _answer(client, session_id, decision="allow", always=True)
        assert response.status_code == 200
        assert reads == [session_id]
        assert len([event for event in response.json()["events"] if event["type"] == "agent.permission_resolved"]) == 2
        assert _poll(client, session_id, waiting).json() == {"status": "allow"}
        assert _poll(client, session_id, other).json() == {"status": "pending"}
        assert [item["id"] for item in _thread(client, session_id)["permissionRequests"]] == [other]


def test_long_poll_wakes_on_committed_permission_answer(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        with TestClient(app) as client, ThreadPoolExecutor() as pool:
            _bootstrap(client)
            session_id = _create_session(client)
            command = _dispatched_run(app, session_id)
            _ask(client, command)
            poll = pool.submit(
                client.get,
                f"/api/v1/daemon-nodes/sbx_alice/permission-requests/{REQUEST_ID}",
                params={"sessionId": session_id, "waitSeconds": 10},
                headers=NODE_AUTH,
            )
            notifier = app.state.context.control_plane_notifier
            deadline = monotonic() + 2
            while not poll.done() and not notifier.waiter_count and monotonic() < deadline:
                sleep(0.01)
            assert notifier.waiter_count == 1
            assert _answer(client, session_id, decision="allow").status_code == 200
            assert poll.result(timeout=2).json()["status"] == "allow"


def test_native_run_stays_starting_until_the_runtime_is_ready(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id, agent="codex", reportRuntimeStartup=True)
        thread = f"/api/v1/threads/{session_id}"
        assert client.get(thread).json()["execution"]["phase"] == "starting"
        for sequence, ready in enumerate((False, True)):
            response = client.post("/api/v1/daemon-nodes/sbx_alice/events", headers=NODE_AUTH, json={
                "type": "run.output.batch",
                "commandId": command["id"], "runId": command["runId"],
                "sessionId": session_id, "agent": "codex", "runtimeStarted": ready,
                "entries": [{"stream": "stdout", "sequence": sequence, "text": "frame"}],
            })
            assert response.status_code == 200, response.text
            assert client.get(thread).json()["execution"]["phase"] == ("running" if ready else "starting")


def test_unnamed_tool_only_allows_a_single_decision(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        session_id = _create_session(client)
        command = _dispatched_run(app, session_id)
        _ask(client, command, toolName="tool")
        assert _answer(client, session_id, decision="allow", always=True).status_code == 400
        assert _answer(client, session_id, decision="allow").status_code == 200
        other = "perm_00000000aaaaaaaa"
        _ask(client, command, id=other, toolName="tool")
        assert _poll(client, session_id, other).json() == {"status": "pending"}


def test_chat_service_cannot_use_owner_cookie_for_permission_decisions(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "gateway")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    thread = _create_session(client)
    _ask(client, _dispatched_run(app, thread))
    client.headers.update({"Authorization": "Bearer gateway", "X-Relay-User-Id": "other"})
    assert _answer(client, thread, decision="allow").status_code == 403
    assert client.put(f"/api/v1/threads/{thread}/permission-mode", json={"mode": "yolo"}).status_code == 403
    assert _poll(client, thread).json() == {"status": "pending"}
