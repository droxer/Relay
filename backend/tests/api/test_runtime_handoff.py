import pytest

import test_agent_model_api as model_api
from test_agent_model_api import _create_agent, _login_alice, _register_node


@pytest.fixture
def env(monkeypatch):
    yield from model_api.env.__wrapped__(monkeypatch)


def setup_agents(env, *capabilities):
    app, client = env
    _register_node(app, ["handoff-validation", "relay-thread-records", *capabilities])
    first_agent = _create_agent(client, displayName="First")
    replacement = _create_agent(client, displayName="Replacement")
    _login_alice(client)
    return first_agent, replacement


def start(env):
    app, client = env
    first_agent, replacement = setup_agents(env)
    result = client.post("/api/v1/agent-runs", json={
        "taskGoal": "Finish the draft", "assignments": [{"agentId": first_agent["id"]}],
    })
    assert result.status_code == 202, result.text
    [command] = app.state.registry.take_commands("node_a", "node_token")
    return first_agent, replacement, command


def finish(app, command, event_type, exit_code=1, **details):
    app.state.registry.handle_event("node_a", {
        "type": event_type, "commandId": command["id"], "leaseId": command["leaseId"],
        "runId": command["runId"], "sessionId": command["sessionId"],
        "agent": command["agent"], "exitCode": exit_code,
        **({"error": "Runtime disconnected"} if event_type == "run.failed" else {}),
        **details,
    }, "node_token")


@pytest.mark.parametrize("failure", ["run.failed", "run.completed"])
def test_failed_agent_hands_off_its_thread_and_workspace_once(env, failure):
    app, _ = env
    first_agent, replacement, first = start(env)
    finish(app, first, failure, agentLog="Draft started before the runtime failed.")
    finish(app, first, failure, agentLog="Replayed terminal report.")

    [successor] = app.state.registry.take_commands("node_a", "node_token")
    assert successor["logicalAgentId"] == replacement["id"]
    assert successor["sessionId"] == first["sessionId"]
    assert successor["workspaceLayout"] == first["workspaceLayout"]
    assert successor["workspaceScope"] == first["workspaceScope"]
    assert "Draft started" in successor["state"]["prior_conversation"]
    assert "Finish the draft" in successor["state"]["task_goal"]
    assert successor["reportExecutionStarted"] is True

    running = app.state.session_store.get_session(first["sessionId"])
    assert running["status"] == "running"
    assert running["decisions"] == []
    handoff = running["collaborationRounds"][-1]["handoffContext"]
    assert handoff["sourceRunId"] == first["runId"]
    assert handoff["targetAgentId"] == replacement["id"]
    assert replacement["id"] in running["participantAgentIds"]
    assert [run["logicalAgentId"] for run in running["agentRuns"]] == [first_agent["id"], replacement["id"]]

    finish(app, successor, "run.completed", exit_code=0)
    completed = app.state.session_store.get_session(first["sessionId"])
    assert completed["status"] == "completed"
    assert [run["status"] for run in completed["agentRuns"]] == ["failed", "completed"]


def test_runtime_handoff_keeps_the_event_boundary_without_reading_all_output(env, monkeypatch):
    app, _ = env
    _, replacement, first = start(env)
    registry = app.state.registry
    registry.handle_event("node_a", {
        "type": "run.output", "commandId": first["id"], "leaseId": first["leaseId"],
        "runId": first["runId"], "sessionId": first["sessionId"], "agent": first["agent"],
        "stream": "stdout", "sequence": 0, "text": "Draft started before the runtime failed.",
    }, "node_token")

    def read_all_events(*_args, **_kwargs):
        pytest.fail("Automatic handoff read the full Thread history")

    with monkeypatch.context() as patch:
        patch.setattr(app.state.session_store, "get_session", read_all_events)
        finish(app, first, "run.failed")

    [successor] = registry.take_commands("node_a", "node_token")
    assert successor["logicalAgentId"] == replacement["id"]
    assert "Draft started" in successor["state"]["prior_conversation"]
    running = app.state.session_store.get_session(first["sessionId"])
    index, handoff = next(
        (index, event["manifest"]["handoffContext"])
        for index, event in enumerate(running["events"])
        if (event.get("manifest") or {}).get("source") == "runtime_failure_handoff"
    )
    assert handoff["sourceEventCount"] == index
    assert handoff["sourceEventId"] == running["events"][index - 1]["id"]
    assert handoff["receipt"]["source"]["sessionEventId"] == handoff["sourceEventId"]
    [rewind_index] = [
        index for index, event in enumerate(running["events"])
        if event["type"] == "agent.stream.rewound" and event["runId"] == first["runId"]
    ]
    assert rewind_index == index + 1
    assert running["events"][rewind_index]["reason"] == "runtime_handoff"
    assert running["agentRuns"][0]["rewound"] is True


def test_failure_of_the_replacement_ends_the_round(env):
    app, _ = env
    _, replacement, first = start(env)
    finish(app, first, "run.failed")
    [successor] = app.state.registry.take_commands("node_a", "node_token")
    assert successor["logicalAgentId"] == replacement["id"]
    finish(app, successor, "run.failed")
    assert app.state.registry.take_commands("node_a", "node_token") == []
    assert app.state.session_store.get_session(first["sessionId"])["status"] == "failed"


def test_an_agent_cannot_hand_off_outside_its_allowed_targets(env):
    app, client = env
    first_agent, _, first = start(env)
    revoked = client.patch(f"/api/v1/agents/{first_agent['id']}", json={"delegationAgentIds": []})
    assert revoked.status_code == 200, revoked.text
    finish(app, first, "run.failed")
    assert app.state.registry.take_commands("node_a", "node_token") == []
    assert app.state.session_store.get_session(first["sessionId"])["status"] == "failed"


def test_revoked_target_is_never_published_after_handoff_is_staged(env, monkeypatch):
    app, client = env
    first_agent, replacement, first = start(env)
    daemon_store = app.state.daemon_store
    with monkeypatch.context() as interrupted:
        interrupted.setattr(daemon_store, "publish_command", lambda *args, **kwargs: None)
        finish(app, first, "run.failed")
    pending = daemon_store.active_run_request_for_session_any_node(first["sessionId"])
    assert daemon_store.get_command(pending["currentCommandId"])["status"] == "pending"

    revoked = client.patch(f"/api/v1/agents/{first_agent['id']}", json={"delegationAgentIds": []})
    assert revoked.status_code == 200, revoked.text
    app.state.registry.reap_stale_runs()

    assert app.state.registry.take_commands("node_a", "node_token") == []
    session = app.state.session_store.get_session(first["sessionId"])
    assert session["status"] == "failed"
    assert replacement["id"] not in session["participantAgentIds"]


def test_output_delivery_failure_does_not_repeat_agent_work(env):
    app, _ = env
    _, _, first = start(env)
    finish(app, first, "run.failed", error="Daemon lost agent output: failed to reach the backend")
    assert app.state.registry.take_commands("node_a", "node_token") == []
    assert app.state.session_store.get_session(first["sessionId"])["status"] == "failed"


@pytest.mark.parametrize("failure", ["run.failed", "run.completed"])
def test_task_keeps_its_execution_owner_through_handoff(env, failure, monkeypatch):
    app, client = env
    first_agent, replacement = setup_agents(env, "task-workspaces", "round-result")
    created = client.post("/api/v1/tasks", json={
        "title": "Deliver the draft", "description": "Include the final checklist.",
        "computerId": first_agent["computerId"], "assignedAgentId": first_agent["id"],
        "acceptancePolicy": "automatic",
    })
    assert created.status_code == 201, created.text
    task_id = created.json()["id"]
    run = client.post(f"/api/v1/tasks/{task_id}/runs", json={})
    assert run.json()["dispatch"]["state"] == "started", run.text
    [first] = app.state.registry.take_commands("node_a", "node_token")
    before = app.state.task_store.get_task(task_id)

    with monkeypatch.context() as guard:
        guard.setattr(app.state.task_store, "get_task", lambda *_: pytest.fail("Handoff loaded Task history"))
        finish(app, first, failure, exit_code=1, agentLog="Error: You've hit your usage limit.")

    [successor] = app.state.registry.take_commands("node_a", "node_token")
    after = app.state.task_store.get_task(task_id)
    assert after["status"] == before["status"]
    assert before["executionOwner"]
    assert after["executionOwner"] == before["executionOwner"]
    history = client.get(f"/api/v1/tasks/{task_id}/workflow-history").json()["threads"]
    [transfer] = history[0]["taskTransfers"]
    assert transfer["kind"] == "recovery"
    assert transfer["from"] == first_agent["id"]
    assert transfer["to"] == replacement["id"]
    assert transfer["stage"] == "queued"
    finish(app, successor, "run.executing")
    history = client.get(f"/api/v1/tasks/{task_id}/workflow-history").json()["threads"]
    assert history[0]["taskTransfers"][0]["stage"] == "assigned"
    assert successor["logicalAgentId"] == replacement["id"]
    assert successor["workspaceSubpath"] == first["workspaceSubpath"]
    assert app.state.session_store.get_session(first["sessionId"])["collaborationRounds"][-1]["workScope"] == {
        "kind": "task", "taskId": task_id,
    }
    assert "Include the final checklist." in successor["state"]["prior_conversation"]
    with monkeypatch.context() as guard:
        guard.setattr(app.state.task_store, "get_task", lambda *_: pytest.fail("Completion loaded Task history"))
        finish(app, successor, "run.completed", exit_code=0, roundResult={"status": "done"})
    assert app.state.task_store.get_task(task_id)["status"] == "done"
    history = client.get(f"/api/v1/tasks/{task_id}/workflow-history").json()["threads"]
    assert history[0]["taskTransfers"][0]["stage"] == "completed"


def test_stopping_a_run_takes_priority_over_a_late_error(env):
    app, client = env
    _, _, first = start(env)
    stop = client.post(f"/api/v1/threads/{first['sessionId']}/decisions", json={"kind": "cancel"})
    assert stop.status_code == 200, stop.text
    finish(app, first, "run.failed")
    assert app.state.registry.take_commands("node_a", "node_token") == []
    assert app.state.session_store.get_session(first["sessionId"])["status"] == "cancelled"


def test_interrupted_handoff_finalization_replays_once(env, monkeypatch):
    app, _ = env
    _, replacement, first = start(env)
    session_store = app.state.session_store
    daemon_store = app.state.daemon_store
    append_event = session_store.append_event

    def interrupt(session_id, event, **kwargs):
        if (event.get("manifest") or {}).get("source") == "runtime_failure_handoff":
            raise RuntimeError("Interrupted before recording handoff")
        return append_event(session_id, event, **kwargs)

    with monkeypatch.context() as interrupted:
        interrupted.setattr(session_store, "append_event", interrupt)
        with pytest.raises(RuntimeError, match="Interrupted before recording handoff"):
            finish(app, first, "run.failed")

    pending = daemon_store.run_request_for_command(first["id"])
    assert pending["currentCommandId"] == first["id"]
    daemon_store.update_run_request(pending["id"], {"state": {
        **pending["state"],
        "_relay_finalization_retry_at": "2000-01-01T00:00:00+00:00",
        "_relay_terminal_claim_expires_at": "2000-01-01T00:00:00+00:00",
    }})

    app.state.registry.reap_stale_runs()

    [successor] = app.state.registry.take_commands("node_a", "node_token")
    assert successor["logicalAgentId"] == replacement["id"]
    session = session_store.get_session(first["sessionId"])
    assert sum(event["type"] == "agent.completed" for event in session["events"]) == 1
    assert sum(round_["source"] == "runtime_failure_handoff" for round_ in session["collaborationRounds"]) == 1


def test_runtime_handoff_avoids_an_unrelated_specialist(env):
    app, client = env
    _register_node(app, ["handoff-validation", "relay-thread-records"])
    source = _create_agent(client, displayName="API", defaultRole="backend_engineer")
    writer = _create_agent(client, displayName="Docs", defaultRole="writer")
    other = _create_agent(client, displayName="Backup", defaultRole="backend_engineer")
    _login_alice(client)
    client.patch(f"/api/v1/agents/{source['id']}", json={"delegationAgentIds": [writer["id"], other["id"]]})
    assert client.post("/api/v1/agent-runs", json={
        "taskGoal": "Finish API", "assignments": [{"agentId": source["id"], "brief": "Keep v1 compatible."}],
    }).status_code == 202
    [command] = app.state.registry.take_commands("node_a", "node_token")
    finish(app, command, "run.failed")
    [next_command] = app.state.registry.take_commands("node_a", "node_token")
    assert next_command["logicalAgentId"] == other["id"]
    assert next_command["state"]["agent_role"] == "backend_engineer"
    assert next_command["state"]["agent_sdlc_stage"] == "implementation"
    assert "Keep v1 compatible." in next_command["state"]["assignment_brief"]
