"""Project Bot action, consultation and Task boundaries."""
import json

import pytest
from fastapi.testclient import TestClient

import test_project_manager_api as manager
from test_relay_mcp_work import call, credential
from test_project_work_delegation import delegation, finish
from test_targeted_consultation_api import _started_event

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


def test_bot_delegates_twice_in_thread_and_checks_results(routing):
    app, client, node, thread, bot, worker = routing
    assert manager._say(client, thread, "Check tests", bot["id"], "coordinate").status_code == 202
    command = manager._take_command(app, node)
    for i in range(2):
        assert [item["agentId"] for item in command["state"]["delegation_candidates"]] == [worker["id"]]
        assert "work.delegation" in command["state"]["project_brief"]
        finish(app, node, command, delegation(worker))
        child = manager._take_command(app, node)
        assert child["sessionId"] == thread and child["logicalAgentId"] == worker["id"]
        assert not child["state"].get("project_manager")
        assert child["state"]["project_reader"]["agentId"] == worker["id"]
        assert not child["state"].get("delegation_candidates")
        evidence = f"Passed check {i}"
        finish(app, node, child, {"status": "done", "evidence": [evidence]})
        command = manager._take_command(app, node)
        assert command["logicalAgentId"] == command["state"]["project_manager"]["agentId"] == bot["id"]
        assert evidence in str(command["state"]["work_predecessor_results"])
    assert not command["state"].get("delegation_candidates")
    finish(app, node, command, {"status": "done", "evidence": ["Verified"]})
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_invalid_bot_delegation_retries_only_the_bot_with_task_guidance(routing):
    app, client, node, thread, bot, worker = routing
    response = manager._say(client, thread, "Implement the change", bot["id"], "coordinate")
    assert response.status_code == 202, response.text
    first = manager._take_command(app, node)
    assert first["state"].get("delegation_candidates")
    assert "relay_get_task" in first["state"]["project_brief"]
    finish(app, node, first, delegation(bot))
    retry = manager._take_command(app, node)
    assert retry["logicalAgentId"] == bot["id"]
    assert "relay_start_task" in retry["state"]["delegation_return"]
    assert not retry["state"].get("delegation_candidates")
    finish(app, node, retry, delegation(worker))
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_refused_bot_can_start_and_monitor_the_existing_task_once(routing):
    app, client, node, thread, bot, worker = routing
    project_id = app.state.session_store.get_session_header(thread)["projectId"]
    task = client.post("/api/v1/tasks", json={
        "title": "Write tests", "projectId": project_id, "assignedAgentId": worker["id"],
    }).json()
    assert manager._say(client, thread, "Write tests", bot["id"], "coordinate").status_code == 202
    finish(app, node, manager._take_command(app, node), delegation(bot))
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


def test_bot_can_consult_then_delegate_and_receive_a_failure(routing):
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
    assert resumed["state"]["delegation_candidates"][0]["agentId"] == worker["id"]
    finish(app, node, resumed, delegation(worker))
    child = manager._take_command(app, node)
    assert child["logicalAgentId"] == worker["id"] and not child["state"].get("automation_report")
    manager._complete(app, node, child, thread, exit_code=1)
    returned = manager._take_command(app, node)
    assert returned["logicalAgentId"] == bot["id"]
    assert "blocked" in str(returned["state"]["work_predecessor_results"])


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


def test_bot_handover_blocks_staged_delegate(setup_env, monkeypatch):
    app, client, node, project, bot, worker = setup_env
    manager._assign(client, project, bot)
    manager._join(setup_env, worker)
    register(app, node)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Check the tests", "intent": "accomplish",
    })
    assert response.status_code == 202, response.text
    first = manager._take_command(app, node)
    registry = app.state.registry
    store = registry.daemon_store
    with monkeypatch.context() as patch:
        patch.setattr(store, "publish_command", lambda *args, **kwargs: None)
        finish(app, node, first, delegation(worker))
    request = store.active_run_request_for_session_any_node(thread)
    staged = store.pending_command_for_run_request(request["id"])
    assert staged["status"] == "pending" and staged["command"]["logicalAgentId"] == worker["id"]
    manager._assign(client, project, worker)
    registry.reap_stale_runs(force=True)
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == bot["id"]
    assert "project_bot_changed" in str(resumed["state"]["work_predecessor_results"])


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


def start_with_bot(setup_env, *, mode="assisted", reports=("automation-report",)):
    app, client, node, project, _, worker = setup_env
    project = client.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": project["version"], "taskRecoveryMode": mode,
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    bot_id = project["botAgentId"]
    manager._join(setup_env, worker)
    register(app, node, reports=reports)
    task = client.post("/api/v1/tasks", json={
        "title": "Verify release", "projectId": project["id"], "assignedAgentId": worker["id"],
    }).json()
    assert not task.get("supervision")
    assert client.post(f"/api/v1/tasks/{task['id']}/runs", json={}).status_code == 202
    first = manager._take_command(app, node)
    record = client.get(f"/api/v1/tasks/{task['id']}?view=record").json()
    assert record["supervision"]["botAgentId"] == bot_id
    return task, first, bot_id


@pytest.mark.parametrize("mode,reports", [("notify", ("automation-report",)), ("assisted", ())])
def test_supervision_does_not_require_or_offer_an_unavailable_advisor(setup_env, mode, reports):
    app, _, node, *_ = setup_env
    task, first, bot_id = start_with_bot(setup_env, mode=mode, reports=reports)
    assert "proactively ask" not in first["state"]["project_brief"]
    finish(app, node, first, {"status": "done", "evidence": ["All checks passed"]})
    assert app.state.task_store.get_task_record(task["id"])["status"] in ("review", "done")


@pytest.mark.parametrize("kind,needs_owner", [("question", False), ("question", True), ("blocker", True), ("blocker", False)])
def test_task_asks_private_bot_for_help_before_yielding_to_owner(setup_env, kind, needs_owner):
    app, client, node, _, _, worker = setup_env
    ctx = app.state.context
    task, first, bot_id = start_with_bot(setup_env)
    assert bot_id in first["state"]["project_brief"]
    assert bot_id not in {entry["agentId"] for entry in first["state"].get("delegation_candidates", [])}
    assert "relay_task_progress" in first["state"]["task_goal"]
    ctx.registry.handle_event(node["id"], _started_event(first), f"token_{node['id']}")
    original = ctx.task_store.get_task_record(task["id"])["executionOwner"]
    finish(app, node, first, {"status": "continue", "messages": [
        {"kind": kind, **({"toAgentId": bot_id} if kind == "question" else {}),
         "text": "The staging checks passed. What should I verify next?"},
    ]})
    advisor = manager._take_command(app, node)
    ctx.registry.handle_event(node["id"], _started_event(advisor), f"token_{node['id']}")
    assert advisor["logicalAgentId"] == bot_id
    record = client.get(f"/api/v1/tasks/{task['id']}?view=record").json()
    assert record["supervision"]["phase"] == "consulting"
    assert advisor["state"]["automation_report"]
    assert "staging checks" in advisor["state"]["task_goal"]
    assert "Verify release" in advisor["state"]["task_goal"]
    assert not advisor.get("connections")
    for field in ("project_manager", "project_reader", "work_result_required", "round_result_file"):
        assert not advisor["state"].get(field)
    reply = "NEEDS_OWNER: Which region should we use?" if needs_owner else "Verify the rollback plan."
    manager._complete(app, node, advisor, first["sessionId"], agent_log=json.dumps({"type": "result", "result": reply}))
    current = ctx.task_store.get_task_record(task["id"])
    assert current["executionOwner"] == original and current["assignedAgentId"] == worker["id"]
    if needs_owner:
        assert current["status"] == "waiting_for_human"
        assert current["waitingRequest"]["inputQuestion"] == "Which region should we use?"
        assert not ctx.registry.take_commands(node["id"], f"token_{node['id']}")
        response = client.post(f"/api/v1/threads/{first['sessionId']}/messages", json={
            "text": "Use the EU region.", "idempotencyKey": "region-answer",
            **({"questionId": current["waitingRequest"]["questionId"]} if kind == "question" else {}),
        })
        assert response.status_code == 202, response.text
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == worker["id"]
    assert resumed["sessionId"] == first["sessionId"]
    if not needs_owner:
        assert reply in resumed["state"]["consultation_return"]
    ctx.registry.handle_event(node["id"], _started_event(resumed), f"token_{node['id']}")
    finish(app, node, resumed, {"status": "done", "evidence": ["Rollback verified"]})
    assert ctx.task_store.get_task_record(task["id"])["status"] in ("review", "done")
    review = client.get(f"/api/v1/tasks/{task['id']}/review").json()
    assert review["agentReportStatus"] == "done", review["reports"]
    assert not review["unresolvedItems"]
    assert [report["agentId"] for report in review["reports"]] == [worker["id"]]
    assert "Typed answer" not in str(review["expectedOutputs"])


def test_disabling_advice_before_publication_resumes_worker_without_bot(setup_env, monkeypatch):
    app, client, node, project, _, worker = setup_env
    task, first, bot_id = start_with_bot(setup_env)
    registry = app.state.registry
    store = registry.daemon_store
    with monkeypatch.context() as patch:
        patch.setattr(store, "publish_command", lambda *args, **kwargs: None)
        finish(app, node, first, {"status": "continue", "messages": [
            {"kind": "question", "toAgentId": bot_id, "text": "How should we verify the release?"},
        ]})
    request = store.active_run_request_for_task(task["id"])
    staged = store.pending_command_for_run_request(request["id"])
    assert staged["command"]["logicalAgentId"] == bot_id
    current = app.state.context.project_store.get_project(project["id"])
    response = client.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": current["version"], "taskRecoveryMode": "notify",
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    })
    assert response.status_code == 200, response.text
    registry.reap_stale_runs(force=True)
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == worker["id"]
    assert "proactively ask" not in resumed["state"]["project_brief"]
