import json

import pytest

import test_project_manager_api as manager
from relay.daemon_registry.dispatch import consultation

setup_env = manager.setup_env


def finish(app, node, thread, cmd, text):
    manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": text}))


@pytest.fixture
def group(setup_env):
    app, client, node, project, first, second = setup_env
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "automation-report", "project-manager-mcp", "project-reader-mcp"],
        "maxConcurrentRuns": 2, "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })
    url = f"/api/v1/projects/{project['id']}"
    project = client.put(url + "/manager", json={
        "expectedVersion": project["version"],
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    bot = project["botAgentId"]
    thread = client.post(url + "/manager/conversation").json()["threadId"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Ship?", "intent": "discuss", "addressAgentIds": [bot, first["id"], second["id"]],
    })
    assert response.status_code == 202, response.text
    opening = manager._take_command(app, node)
    finish(app, node, thread, opening, "Any risks?")
    return app, client, node, thread, response.json()["activeRoundId"], bot


def take(app, node):
    return app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_parallel_group(group):
    app, client, node, thread, source, bot = group
    first, second = take(app, node)
    for cmd in (first, second):
        assert cmd["discussionOpening"] and cmd["state"]["automation_report"]
        assert not cmd["state"].get("project_manager")
        assert len(json.loads(cmd["state"]["task_goal"].splitlines()[-1])["messages"]) == 1
    finish(app, node, thread, second, "Second.")
    app.state.registry.reap_stale_runs()
    assert not take(app, node)
    finish(app, node, thread, first, "First.")
    closing = manager._take_command(app, node)
    assert closing["logicalAgentId"] == bot
    context = json.loads(closing["state"]["task_goal"].splitlines()[-1])
    assert [m["text"] for m in context["messages"]] == ["Any risks?", "First.", "Second."]
    finish(app, node, thread, closing, "Wait.")
    messages = app.state.session_store.discussion_messages(thread, source)
    assert len(messages) == 4 and all(m["status"] == "acknowledged" for m in messages)


@pytest.mark.parametrize("action", ["pause", "stop", "timeout", "queue"])
def test_parallel_controls(group, action, monkeypatch):
    app, client, node, thread, source, bot = group
    first, second = take(app, node)
    finish(app, node, thread, first, "First.")
    base = f"/api/v1/threads/{thread}"
    pause = f"{base}/deliberations/{source}/pause"
    if action == "pause":
        assert client.put(pause, json={"paused": True}).is_success
    if action == "queue":
        assert client.post(base + "/queue", json={"action": "enqueue", "id": "next", "text": "Next?"}).is_success
    if action == "stop":
        assert client.post(base + "/cancellations", json={}).is_success
    if action == "timeout":
        monkeypatch.setattr(consultation, "PEER_TIMEOUT_SECONDS", 0)
        parent = app.state.daemon_store.active_run_request_for_session_any_node(thread)
        app.state.registry.activate_run_request(parent["id"])
    if action in ("timeout", "stop"):
        [cancel] = take(app, node)
        assert cancel["type"] == "run.cancel" and cancel["commandId"] == second["id"]
        assert app.state.daemon_store.active_run_request_for_session_any_node(thread)
    finish(app, node, thread, second, "Second.")
    if action in ("stop", "queue"):
        assert not take(app, node)
        assert app.state.session_store.discussion_messages(thread, source)[0]["status"] == "acknowledged"
        return
    if action == "pause":
        assert not take(app, node)
        assert client.put(pause, json={"paused": False}).is_success
    closing = manager._take_command(app, node)
    assert closing["logicalAgentId"] == bot
    context = json.loads(closing["state"]["task_goal"].splitlines()[-1])
    assert len(context["missing"]) == int(action == "timeout")


def test_progress_is_scoped_and_does_not_expose_command_records(group):
    app, client, node, thread, source, _ = group
    url = f"/api/v1/threads/{thread}/deliberations/{source}/progress"
    assert [p["status"] for p in client.get(url).json()["participants"]] == ["pending", "pending"]
    first, second = take(app, node)
    finish(app, node, thread, second, "Second.")
    rows = client.get(url).json()["participants"]
    assert rows == [
        {"agentId": first["logicalAgentId"], "status": "delivered", "text": "Any risks?"},
        {"agentId": second["logicalAgentId"], "status": "acknowledged", "text": "Second."},
    ]
    assert client.get(url.replace(source, "old")).json() == {"participants": []}
    client.post("/api/v1/auth/logout")
    assert client.get(url).status_code in (401, 403)
