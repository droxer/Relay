"""A Project Bot coordinates work through Tasks, even on delegation-capable nodes."""
import json

import pytest
from fastapi.testclient import TestClient

import test_project_manager_api as manager
from test_relay_mcp_work import call, credential
from test_project_work_delegation import delegation, finish

setup_env = manager.setup_env


@pytest.fixture(params=["private", "linked"])
def routing(setup_env, request):
    app, client, node, project, bot, worker = setup_env
    if request.param == "private":
        project = client.put(f"/api/v1/projects/{project['id']}/manager", json={
            "expectedVersion": project["version"],
            "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
        }).json()["project"]
        bot = project["botAgent"]
        assert app.state.agent_store.get_agent(bot["id"]) is None
    else:
        manager._assign(client, project, bot)
    manager._join(setup_env, worker)
    register(app, node)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    return app, client, node, thread, bot, worker


def test_explicit_bot_delegation_requires_task(routing):
    app, client, node, thread, bot, worker = routing
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Implement the change", "intent": "accomplish",
        "addressAgentIds": [bot["id"]], "delegateAgentId": worker["id"],
    })
    assert response.status_code == 409, response.text
    assert "project_bot_task_required" in response.text
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_bot_delegation_retries_only_the_bot_with_task_guidance(routing):
    app, client, node, thread, bot, worker = routing
    response = manager._say(client, thread, "Implement the change", bot["id"], "coordinate")
    assert response.status_code == 202, response.text
    first = manager._take_command(app, node)
    assert not first["state"].get("delegation_candidates")
    assert "relay_get_task" in first["state"]["project_brief"]
    finish(app, node, first, delegation(worker))
    retry = manager._take_command(app, node)
    assert retry["logicalAgentId"] == bot["id"]
    assert "relay_start_task" in retry["state"]["delegation_return"]
    finish(app, node, retry, delegation(worker))
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_refused_bot_can_start_and_monitor_the_existing_task_once(routing):
    app, client, node, thread, bot, worker = routing
    project_id = app.state.session_store.get_session_header(thread)["projectId"]
    task = client.post("/api/v1/tasks", json={
        "title": "Write tests", "projectId": project_id, "assignedAgentId": worker["id"],
    }).json()
    assert manager._say(client, thread, "Write tests", bot["id"], "coordinate").status_code == 202
    finish(app, node, manager._take_command(app, node), delegation(worker))
    retry = manager._take_command(app, node)
    assert retry["logicalAgentId"] == bot["id"]
    token = credential(app, node, retry)
    with TestClient(app) as mcp:
        started = call(mcp, token, "relay_start_task", taskId=task["id"])
        assert started["dispatch"]["state"] == "started"
        command = manager._take_command(app, node)
        assert command["logicalAgentId"] == worker["id"]
        assert command["sessionId"] == started["threadId"] != thread
        again = call(mcp, token, "relay_start_task", taskId=task["id"])
        assert again["dispatch"]["code"] == "task_execution_active"
        current = call(mcp, token, "relay_get_task", taskId=task["id"])["task"]
        assert current["supervision"]["revision"] == 1
        assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_bot_can_still_ask_a_question(routing):
    app, client, node, thread, bot, worker = routing
    response = manager._say(client, thread, "Check the risks", bot["id"], "consult")
    assert response.status_code == 202, response.text
    first = manager._take_command(app, node)
    finish(app, node, first, {"status": "continue", "messages": [
        {"kind": "question", "toAgentId": worker["id"], "text": "Which risks remain?"},
    ]})
    peer = manager._take_command(app, node)
    assert peer["logicalAgentId"] == worker["id"]
    assert worker["id"] in first["state"]["project_brief"]
    assert peer["state"]["automation_report"] and "Which risks remain?" in peer["state"]["task_goal"]
    assert not peer["state"].get("project_manager") and not peer["state"].get("project_reader")
    assert not peer.get("connections") and not peer["state"].get("work_result_required")
    manager._complete(app, node, peer, thread, agent_log=json.dumps({"type": "result", "result": "Check upgrades."}))
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == bot["id"]
    assert "Check upgrades." in resumed["state"]["consultation_return"]


def register(app, node, *, results=("work-results", "round-result"), reports=("automation-report",)):
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}",
        "protocolVersion": 1, "maxConcurrentRuns": 3, "supportedAgents": ["codex", "claude"],
        "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
        "capabilities": ["workspace-scope", "thread-workspaces", "project-workspaces", "project-manager",
                         "project-manager-mcp", "project-reader-mcp", *results,
                         "direct-delegation", *reports, "relay-thread-records", "handoff-validation"],
    })


@pytest.mark.parametrize("legacy", [True, False])
def test_bot_cannot_share_execution_round_with_worker(routing, legacy):
    app, client, node, thread, bot, worker = routing
    if legacy:
        register(app, node, results=())
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "intent": "accomplish", "text": "Build", "addressAgentIds": [bot["id"], worker["id"]],
    })
    assert response.status_code == 400 and "project_bot_task_required" in response.text
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_unaddressed_project_run_and_failure_stay_with_bot(routing):
    app, client, node, thread, bot, _ = routing
    project = app.state.session_store.get_session_header(thread)["projectId"]
    response = client.post("/api/v1/agent-runs", json={"projectId": project, "taskGoal": "Coordinate the release"})
    assert response.status_code == 202, response.text
    assert response.json()["participantAgentIds"] == [bot["id"]]
    first = manager._take_command(app, node)
    assert first["logicalAgentId"] == bot["id"] and not first["state"].get("team_plan_candidates")
    manager._complete(app, node, first, first["sessionId"], exit_code=1)
    for cmd in app.state.registry.take_commands(node["id"], f"token_{node['id']}"):
        assert cmd["logicalAgentId"] == bot["id"]


def test_consultation_never_falls_back_to_execution(routing):
    app, client, node, thread, bot, worker = routing
    register(app, node, reports=())
    assert manager._say(client, thread, "Ask", bot["id"], "ask").status_code == 202
    finish(app, node, manager._take_command(app, node), {"status": "continue", "messages": [
        {"kind": "question", "toAgentId": worker["id"], "text": "Any risks?"},
    ]})
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == bot["id"]
    assert "relay_get_task" in resumed["state"]["consultation_return"]


def test_recovery_rechecks_bot_role_after_delegation_was_staged(setup_env, monkeypatch):
    app, client, node, project, requester, worker = setup_env
    manager._join(setup_env, requester)
    manager._join(setup_env, worker)
    register(app, node)
    response = client.post("/api/v1/agent-runs", json={
        "projectId": project["id"], "taskGoal": "Check tests", "assignments": [{"agentId": requester["id"]}],
    })
    assert response.status_code == 202, response.text
    first = manager._take_command(app, node)
    registry = app.state.registry
    store = registry.daemon_store
    with monkeypatch.context() as patch:
        patch.setattr(store, "publish_command", lambda *args, **kwargs: None)
        finish(app, node, first, delegation(worker))
    request = store.active_run_request_for_session_any_node(first["sessionId"])
    staged = store.pending_command_for_run_request(request["id"])
    assert staged["status"] == "pending" and staged["command"]["logicalAgentId"] == worker["id"]
    manager._assign(client, project, requester)
    registry.reap_stale_runs(force=True)
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == requester["id"]
    assert "project_bot_task_required" in str(resumed["state"]["work_predecessor_results"])
