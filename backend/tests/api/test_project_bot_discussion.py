import json

import pytest
from fastapi.testclient import TestClient

from relay.collaboration.conversation.mailbox import inbox, outbox, round_messages

import test_project_manager_api as manager

setup_env = manager.setup_env
managed_env = manager.managed_env


def _archive(app, thread):
    events = app.state.session_store.get_session(thread)["events"]
    [messages] = [event["agentMessages"] for event in events if "agentMessages" in event]
    return messages


def _ready(app, node):
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "automation-report", "project-manager-mcp", "project-reader-mcp"],
        "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })


@pytest.mark.parametrize("follow_up", [True, False])
def test_project_bot_frames_and_closes_group_chat(managed_env, follow_up):
    app, client, node, project, bot, agent = managed_env
    manager._join(managed_env, agent)
    _ready(app, node)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Can we ship?", "intent": "discuss", "addressAgentIds": [agent["id"], bot["id"]],
    })
    assert response.status_code == 202, response.text
    turns = [(bot, "Frame", "Builder, what passed?"), (agent, "evidence", "Fresh installs passed.")]
    if follow_up:
        turns.extend([(bot, "recommendation", "@Builder What about upgrades?"), (agent, "evidence", "They fail.")])
    turns.append((bot, "recommendation", "Hold for upgrade testing."))
    for index, (speaker, instruction, reply) in enumerate(turns):
        cmd = manager._take_command(app, node)
        assert cmd["logicalAgentId"] == speaker["id"]
        state = cmd["state"]
        assert state["automation_report"] and not state.get("project_manager") and not state.get("project_reader")
        assert instruction in state["task_goal"]
        context = json.loads(state["task_goal"].splitlines()[-1])
        assert len(context["messages"]) == index
        assert context["inbox"] == ([] if index == 0 else [{
            "kind": "response" if speaker == bot else "question", "messageIndex": index - 1,
        }])
        manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": reply}))
    detail = client.get(f"/api/v1/threads/{thread}").json()
    assert detail["status"] == "completed"
    assert detail["discussionEnd"]["reason"] == "natural"
    messages = _archive(app, thread)
    questions = outbox(messages, bot["id"])
    answers = inbox(messages, bot["id"])
    assert questions == inbox(messages, agent["id"])
    assert len(questions) == len(answers) == (2 if follow_up else 1)
    assert len({m["id"] for m in messages}) == len(messages)
    assert [m["inReplyTo"] for m in answers] == [m["id"] for m in questions]
    assert all(m["status"] == "acknowledged" and "text" not in m for m in messages)
    assert [m["sourceRunId"] for m in messages] == [run["id"] for run in detail["agentRuns"][:-1]]
    assert [m["recipientRunId"] for m in messages] == [run["id"] for run in detail["agentRuns"][1:]]
    duplicate = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Summarize", "intent": "discuss", "addressAgentIds": [bot["id"]],
        "deliberation": {"summaryOfRoundId": detail["activeRoundId"]},
    })
    assert duplicate.status_code == 409
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_private_bot_coordinates_large_roster_and_skips_removed_member(setup_env):
    app, client, node, project, planner, builder = setup_env
    _ready(app, node)
    client.post("/api/v1/auth/logout")
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    peers = [planner, builder, *[
        manager.setup_api._agent(client, app, node, f"Peer{i}", "codex") for i in range(5)
    ]]
    disabled = manager.setup_api._agent(client, app, node, "Disabled", "codex")
    manager.setup_api._login_alice(client)
    url = f"/api/v1/projects/{project['id']}"
    saved = client.put(url + "/manager", json={
        "expectedVersion": project["version"],
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    bot = saved["botAgentId"]
    members = [*saved["members"], *[{"agentId": a["id"], "role": "implementer"} for a in peers]]
    members.insert(1, {"agentId": disabled["id"], "role": "implementer", "enabled": False})
    current = client.patch(url, json={"expectedVersion": saved["version"], "members": members}).json()["project"]
    thread = client.post(url + "/manager/conversation").json()["threadId"]
    messages = f"/api/v1/threads/{thread}/messages"
    topic = " ".join("@" + a["displayName"] for a in peers) + " Can we ship?"
    assert client.post(messages, json={"text": topic, "intent": "discuss"}).status_code == 400
    body = {"text": "@Atlas " + topic, "intent": "discuss"}
    assert client.post(messages, json=body).status_code == 409
    ids = [bot, *[peer["id"] for peer in peers]]
    assert client.post(messages, json={**body, "confirmedDiscussionAgentIds": ids[:-1]}).status_code == 409
    everyone = {"text": "Can we ship?", "intent": "discuss", "addressAgentIds": ["@project-everyone"]}
    preview = client.post(messages, json=everyone)
    assert preview.status_code == 409, preview.text
    assert [len(group) for group in preview.json()["detail"]["groups"]] == [5, 2]
    assert set(preview.json()["detail"]["participants"]) == set(ids)
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    response = client.post(messages, json={**everyone, "confirmedDiscussionAgentIds": ids})
    assert response.status_code == 202, response.text
    cmd = manager._take_command(app, node)
    assert cmd["logicalAgentId"] == bot
    context = json.loads(cmd["state"]["task_goal"].splitlines()[-1])
    assert [len(group) for group in context["groups"]] == [5, 2]
    removed = client.patch(url, json={"expectedVersion": current["version"], "members": members[:-1]})
    assert removed.is_success, removed.text
    for i, speaker in enumerate([*peers[:-1], {"id": bot}]):
        manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": f"Evidence {i}"}))
        cmd = manager._take_command(app, node)
        assert cmd["logicalAgentId"] == speaker["id"]
    context = json.loads(cmd["state"]["task_goal"].splitlines()[-1])
    assert context["missing"] == ["Peer4"]
    assert len(context["messages"]) == 7
    assert [item["messageIndex"] for item in context["inbox"]] == list(range(1, 7))
    manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": "Wait for Peer4."}))
    assert client.get(f"/api/v1/threads/{thread}").json()["status"] == "completed"
    questions = outbox(_archive(app, thread), bot)
    assert [m["recipientId"] for m in questions] == ids[1:]
    assert [m["status"] for m in questions] == ["acknowledged"] * 6 + ["failed"]


@pytest.mark.parametrize("interrupt", ["queued", "retry", "recovery"])
def test_bot_closing_turn_respects_owner_controls(managed_env, interrupt):
    app, client, node, project, bot, agent = managed_env
    _ready(app, node)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    base = f"/api/v1/threads/{thread}"
    request = {"text": "Can we ship?", "intent": "discuss", "addressAgentIds": [bot["id"], agent["id"]]}
    assert client.post(base + "/messages", json=request).status_code == 202
    source = client.get(base).json()["activeRoundId"]
    pause = f"{base}/deliberations/{source}/pause"
    for i, text in enumerate(["Can we upgrade?", "Upgrades fail."]):
        cmd = manager._take_command(app, node)
        if i and interrupt == "queued":
            assert client.post(base + "/queue", json={
                "action": "enqueue", "id": "update", "text": "What about rollback?",
            }).is_success
        if i and interrupt == "recovery":
            assert client.put(pause, json={"paused": True}).is_success
        manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": text}))
    if interrupt == "queued":
        assert client.get(base).json()["discussionEnd"]["reason"] == "queued_message"
        assert [m["status"] for m in _archive(app, thread)] == ["acknowledged", "cancelled"]
        return
    if interrupt == "recovery":
        assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
        assert client.put(pause, json={"paused": False}).is_success
    cmd = manager._take_command(app, node)
    assert cmd["logicalAgentId"] == bot["id"]
    if interrupt == "retry":
        manager._complete(app, node, cmd, thread, agent_log="", exit_code=1)
        assert client.get(base).json()["discussionEnd"]["roundId"] == source
        assert [m["status"] for m in _archive(app, thread)] == ["acknowledged", "failed"]
        retry = client.post(base + "/messages", json={
            "text": "Summarize", "intent": "discuss", "addressAgentIds": [bot["id"]],
            "deliberation": {"summaryOfRoundId": source},
        })
        assert retry.status_code == 202, retry.text
        cmd = manager._take_command(app, node)
        assert cmd["logicalAgentId"] == bot["id"]
        assert "Upgrades fail." in cmd["state"]["task_goal"]
        assert "Can we ship?" in cmd["state"]["task_goal"]
        assert "recommendation" in cmd["state"]["task_goal"]
    manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": "Hold."}))
    app.state.registry.reap_stale_runs()
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_bot_gets_missing_input_when_placement_is_lost(managed_env, monkeypatch):
    app, client, node, project, bot, agent = managed_env
    _ready(app, node)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "What do we need?", "intent": "discuss", "addressAgentIds": [bot["id"], agent["id"]],
    })
    assert response.status_code == 202, response.text
    cmd = manager._take_command(app, node)
    validate = app.state.registry.logical_assignment_validator

    def unavailable(assignment):
        if assignment["agentId"] == agent["id"]:
            raise ValueError("Placement unavailable")
        validate(assignment)

    monkeypatch.setattr(app.state.registry, "logical_assignment_validator", unavailable)
    manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": "Any risks?"}))
    closing = manager._take_command(app, node)
    assert closing["logicalAgentId"] == bot["id"]
    assert json.loads(closing["state"]["task_goal"].splitlines()[-1])["missing"] == ["Builder"]


@pytest.fixture
def active_discussion(managed_env):
    app, client, node, project, bot, agent = managed_env
    _ready(app, node)
    manager._join(managed_env, agent)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Ship?", "intent": "discuss", "addressAgentIds": [bot["id"], agent["id"]],
    })
    assert response.status_code == 202, response.text
    return thread, response.json()["activeRoundId"], manager._take_command(app, node)


def test_queued_direct_question_leaves_bot_discussion(managed_env, active_discussion):
    _, client, _, _, _, agent = managed_env
    thread, _, _ = active_discussion
    response = client.post(f"/api/v1/threads/{thread}/queue", json={
        "action": "enqueue", "id": "private", "text": "@Builder Can you explain?",
    })
    assert response.is_success, response.text
    assert response.json()["messages"][0]["addressAgentIds"] == [agent["id"]]
    follow_up = client.post(f"/api/v1/threads/{thread}/queue", json={
        "action": "enqueue", "id": "bot", "text": "What should I do next?",
    })
    assert follow_up.json()["messages"][1]["addressAgentIds"] == ["@project-bot"]


@pytest.mark.parametrize("loss", ["bot", "peer"])
def test_publication_refusal_keeps_discussion_history(managed_env, active_discussion, monkeypatch, loss):
    app, client, node, _, bot, agent = managed_env
    thread, _, cmd = active_discussion
    registry = app.state.registry
    original = registry._publication_refusal

    def refuse(project_id, agent_id, *args, **kwargs):
        if agent_id == agent["id"]:
            return "project_bot_changed" if loss == "bot" else "project_agent_not_member"
        return original(project_id, agent_id, *args, **kwargs)

    monkeypatch.setattr(registry, "_publication_refusal", refuse)
    question = "@Builder Any risks?"
    manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": question}))
    if loss == "peer":
        closing = manager._take_command(app, node)
        assert closing["logicalAgentId"] == bot["id"]
        assert json.loads(closing["state"]["task_goal"].splitlines()[-1])["missing"] == ["Builder"]
        manager._complete(app, node, closing, thread, agent_log=json.dumps({"type": "result", "result": "Missing evidence."}))
    detail = client.get(f"/api/v1/threads/{thread}").json()
    assert detail["discussionEnd"]["unanswered"] == [question]
    assert detail["discussionEnd"]["reason"] == ("stopped" if loss == "bot" else "natural")
    assert not registry.take_commands(node["id"], f"token_{node['id']}")


def test_recovery_cannot_rewind_another_replicas_turn(managed_env, active_discussion):
    from relay.daemon_registry.dispatch.discussion import skip_unavailable_speaker

    app, client, node, _, _, _ = managed_env
    thread, source, cmd = active_discussion
    pause = f"/api/v1/threads/{thread}/deliberations/{source}/pause"
    store = app.state.daemon_store
    for index, text in enumerate(["Question", "Answer", "@Builder Explain?", "Detailed answer"]):
        assert client.put(pause, json={"paused": True}).is_success
        manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": text}))
        current = store.active_run_request_for_session_any_node(thread)
        if index == 1:
            stale = current
        if index < 3:
            assert client.put(pause, json={"paused": False}).is_success
            cmd = manager._take_command(app, node)
    assert stale["currentIndex"] == current["currentIndex"] == 0
    skip_unavailable_speaker(app.state.registry, stale)
    saved = store.get_run_request(current["id"])
    assert saved["currentIndex"] == 0
    assert len(saved["state"]["_relay_deliberation"]["positions"]) == 4
    assert client.put(pause, json={"paused": False}).is_success
    closing = manager._take_command(app, node)
    assert "Detailed answer" in closing["state"]["task_goal"]
    manager._complete(app, node, closing, thread, agent_log=json.dumps({"type": "result", "result": "Hold."}))


def test_stop_bot_discussion_before_peers(managed_env, active_discussion):
    app, client, node, *_ = managed_env
    thread, source, cmd = active_discussion
    base = f"/api/v1/threads/{thread}"
    assert client.put(f"{base}/deliberations/{source}/pause", json={"paused": True}).is_success
    manager._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": "@Builder Risks?"}))
    assert client.post(base + "/cancellations", json={}).status_code == 202
    app.state.registry.reap_stale_runs()
    assert [m["status"] for m in _archive(app, thread)] == ["cancelled"]
    assert client.get(base).json()["discussionEnd"] == {
        "reason": "stopped", "roundId": source, "unanswered": ["@Builder Risks?"],
    }
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_everyone_requires_eligible_peers_and_discussion_intent(managed_env):
    app, client, node, project, bot, agent = managed_env
    _ready(app, node)
    thread = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    url = f"/api/v1/threads/{thread}/messages"
    body = {"text": "What is missing?", "addressAgentIds": ["@project-everyone"]}
    assert client.post(url, json=body).status_code == 400
    body["intent"] = "discuss"
    empty = client.post(url, json=body)
    assert empty.status_code == 409 and empty.json()["detail"]["code"] == "discussion_unavailable"
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    manager._join(managed_env, agent)
    assert client.post(url, json=body).status_code == 202
    cmd = manager._take_command(app, node)
    assert cmd["logicalAgentId"] == bot["id"]
    assert json.loads(cmd["state"]["task_goal"].splitlines()[-1])["participants"] == ["Planner", "Builder"]


def test_asking_project_bot_preserves_waiting_task(setup_env):
    app, client, node, project, _, builder = setup_env
    saved = client.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": project["version"],
        "agent": {"displayName": "Relay Bot", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    manager._join(setup_env, builder)
    command = manager._run_task(setup_env, {"title": "Verify fixes", "assignedAgentId": builder["id"]})
    thread = command["sessionId"]
    requests = app.state.daemon_store
    task_id = requests.active_run_request_for_session_any_node(thread)["taskId"]
    asked = TestClient(app).post(f"/api/v1/daemon-nodes/{node['id']}/events", json={
        "type": "run.completed", "commandId": command["id"], "leaseId": command["leaseId"],
        "sessionId": thread, "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
        "agentLog": "Need input.", "roundResult": {"status": "blocked", "question": "Which commits?"},
    }, headers={"Authorization": f"Bearer token_{node['id']}"})
    assert asked.is_success, asked.text
    task_url = f"/api/v1/tasks/{task_id}"
    question = client.get(task_url).json()["awaiting"]["questionId"]
    messages = f"/api/v1/threads/{thread}/messages"
    help_request = {
        "text": "@Relay Bot 提供一下", "intent": "accomplish",
        "addressAgentIds": [saved["botAgentId"]], "questionId": question,
        "idempotencyKey": "ask-bot",
    }
    stale = client.post(messages, json={**help_request, "questionId": "old-question"})
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "question_superseded"

    response = client.post(messages + "?view=compact", json=help_request)
    assert response.status_code == 202, response.text
    bot = manager._take_command(app, node)
    assert bot["logicalAgentId"] == saved["botAgentId"]
    discussion = requests.active_run_request_for_session_any_node(thread)
    assert not discussion.get("taskId")
    assert discussion["assignments"][0]["mode"] == "ask"
    manager._complete(app, node, bot, thread)
    assert client.get(task_url).json()["awaiting"]["questionId"] == question
    resumed = client.post(messages, json={
        "text": "Verify abc123", "questionId": question, "addressAgentIds": [builder["id"]],
    })
    assert resumed.status_code == 202, resumed.text
    assert requests.active_run_request_for_session_any_node(thread)["taskId"] == task_id


def test_mailbox_survives_dispatch_and_duplicate_completion(managed_env, active_discussion):
    app, _, node, _, bot, peer = managed_env
    thread, _, opening = active_discussion
    store = app.state.daemon_store
    log = json.dumps({"type": "result", "result": "What did you find?"})
    manager._complete(app, node, opening, thread, agent_log=log)
    request = store.active_run_request_for_session_any_node(thread)
    [question] = round_messages(request, store.get_command(request["currentCommandId"]))
    assert question["status"] == "pending"
    assert question["senderId"] == bot["id"] and question["recipientId"] == peer["id"]
    command = manager._take_command(app, node)
    manager._complete(app, node, opening, thread, agent_log=log)
    reloaded = store.get_run_request(request["id"])
    assert round_messages(reloaded, store.get_command(opening["id"])) == [question]
    assert round_messages(reloaded, store.get_command(command["id"])) == [
        {**question, "status": "delivered", "recipientRunId": command["runId"]},
    ]
    manager._complete(app, node, command, thread, agent_log="", exit_code=1)
    closing = manager._take_command(app, node)
    manager._complete(app, node, closing, thread, agent_log=json.dumps({"type": "result", "result": "Hold."}))
    assert _archive(app, thread) == [{**question, "status": "failed", "recipientRunId": command["runId"]}]


def test_summary_retry_distinguishes_missing_follow_up_from_first_answer(managed_env, active_discussion):
    app, client, node, project, bot, peer = managed_env
    thread, source, command = active_discussion
    for i, reply in enumerate(["Risks?", "Build passed.", "@Builder What about upgrades?", "", ""]):
        if i:
            command = manager._take_command(app, node)
        manager._complete(app, node, command, thread, exit_code=0 if reply else 1,
                          agent_log=json.dumps({"type": "result", "result": reply}))
    store = app.state.session_store
    messages = store.discussion_messages(thread, source)
    assert messages == _archive(app, thread)
    assert [m["status"] for m in inbox(messages, peer["id"])] == ["acknowledged", "failed"]
    other = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    assert store.discussion_messages(other, source) == []
    retry = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "Summarize", "intent": "discuss", "addressAgentIds": [bot["id"]],
        "deliberation": {"summaryOfRoundId": source},
    })
    assert retry.status_code == 202, retry.text
    summary = manager._take_command(app, node)
    context = json.loads(summary["state"]["task_goal"].splitlines()[-1])
    assert context["messages"][-3:] == [
        {"speaker": "Builder", "text": "Build passed."},
        {"speaker": bot["displayName"], "text": "@Builder What about upgrades?"},
        {"speaker": "Builder", "text": "[No reply to the follow-up question]"},
    ]


def test_failed_dispatch_archives_outstanding_invitations(managed_env, active_discussion):
    app, client, node, _, _, _ = managed_env
    thread, source, opening = active_discussion
    pause = f"/api/v1/threads/{thread}/deliberations/{source}/pause"
    assert client.put(pause, json={"paused": True}).is_success
    manager._complete(app, node, opening, thread, agent_log=json.dumps({"type": "result", "result": "Risks?"}))
    request = app.state.daemon_store.active_run_request_for_session_any_node(thread)
    [pending] = round_messages(request)
    assert pending["status"] == "pending"
    app.state.registry._fail_run_request(request, "Dispatch unavailable")
    assert app.state.session_store.discussion_messages(thread, source) == [{**pending, "status": "failed"}]
