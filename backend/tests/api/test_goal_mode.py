"""Goal progression through real admission, command leases and replay."""
import pytest
from fastapi.testclient import TestClient
from relay.app import create_app
from relay.api.computers.daemon_events import daemon_node_event
from test_team_routes import ALICE, PROJECT_CAPABILITY, _agent, _bootstrap, _user, _login, _mark_executing, _setup_admin_client

NODE = "test_node_alice"
TOKEN = "node_token"


@pytest.fixture
def world(tmp_path, monkeypatch, request):
    second = getattr(request, "param", "claude")
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    _user(client, "alice")
    agents = [_agent(client, "alice", name, runtime) for name, runtime in
              (("Developer", "codex"), ("Tester", second))]
    app.state.registry.register({
        "sandboxId": NODE, "userId": ALICE, "workspaceId": "machine-alice",
        "token": TOKEN, "workspacePath": "/workspace/alice", "protocolVersion": 1,
        "supportedAgents": ["codex", second], "status": "ready",
        "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
                         "round-result", "work-results", "agent-skills", "image-attachments",
                         "goal-mode-v1", "codex-goal-v1"],
    })
    _login(client, "alice")
    return app, client, [{"agentId": a["id"]} for a in agents]


def start(world, *, count=2, **options):
    _, client, assignments = world
    return client.post("/api/v1/agent-runs", json={
        "taskGoal": "Fix CSV export", "assignments": assignments[:count],
        "goalMode": {"criteria": ["Empty table exports"], **options},
    })


def take(app):
    [command] = app.state.registry.take_commands(NODE, TOKEN)
    _mark_executing(app, NODE, command)
    return command


def finish(app, command, verdict=None, evidence="empty table test", **extra):
    goal = command["state"]["goal_mode"]
    work = {"status": "done", "evidence": [evidence]}
    if verdict:
        work["goalDecision"] = {
            "version": 1, "goalId": goal["goalId"], "iteration": goal["iteration"],
            "runId": command["runId"], "verdict": verdict,
            "checks": [{"id": "c1", "state": "met" if verdict == "met" else "open",
                        "refs": [command["runId"]]}], "next": "Handle empty table",
        }
    event = {
        "type": "run.completed", "commandId": command["id"], "sessionId": command["sessionId"],
        "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
        "roundResult": {"status": "done", "runId": command["runId"], "work": work}, **extra,
    }
    for _ in range(2):
        app.state.registry.handle_event(NODE, daemon_node_event(event), TOKEN)


def test_revise_then_met(world):
    app, _, _ = world
    response = start(world, maxRounds=2)
    assert response.status_code == 202, response.text
    first = take(app)
    assert first["state"]["goal_mode"]["evaluate"] is False
    assert not first["state"].get("optional_completion_report")
    finish(app, first, "met")
    check = take(app)
    assert check["state"]["goal_mode"]["evaluate"]
    assert check["state"]["round_result_file"]
    finish(app, check, "revise")
    again = take(app)
    assert again["sessionId"] == first["sessionId"]
    assert again["state"]["goal_mode"]["iteration"] == 2
    assert "Handle empty table" in again["state"]["goal_mode"]["feedback"]
    finish(app, again)
    finish(app, take(app), "met")
    session = app.state.session_store.get_session(first["sessionId"])
    assert len(session["collaborationRounds"]) == 2
    assert session["workOutcome"] == "reported_done"
    assert not app.state.registry.take_commands(NODE, TOKEN)


@pytest.mark.parametrize("verdict", [None, "revise"])
def test_missing_or_exhausted_waits(world, verdict):
    app, _, _ = world
    assert start(world, maxRounds=1).status_code == 202
    finish(app, take(app))
    check = take(app)
    finish(app, check, verdict)
    assert app.state.session_store.get_session(check["sessionId"])["workOutcome"] == "blocked"
    assert not app.state.registry.take_commands(NODE, TOKEN)


@pytest.mark.parametrize("case", ["without_native_capability", "round_limit", "other_runtime"])
def test_single_agent_uses_relay_when_native_cannot_meet_request(world, case):
    app, client, assignments = world
    if case == "without_native_capability":
        app.state.registry.update_status(NODE, {
            "status": "ready", "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
                                               "round-result", "work-results", "goal-mode-v1"],
        })
    selected = assignments[1:] if case == "other_runtime" else assignments[:1]
    options = {"maxRounds": 2} if case == "round_limit" else {}
    assert start((app, client, selected), count=1, **options).status_code == 202
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == "relay"
    finish(app, command, "revise")
    next_command = take(app)
    assert next_command["state"]["goal_mode"]["iteration"] == 2
    assert next_command["state"]["goal_mode"]["driver"] == "relay"


@pytest.mark.parametrize("world", ["claude", "antigravity"], indirect=True)
@pytest.mark.parametrize("status,verdict", [("reported", "met"), ("reported", "revise"), (None, "met"), ("reported", None)])
def test_native_cli_requires_both_runtime_and_evidence(world, status, verdict):
    app, client, assignments = world
    app.state.registry.update_status(NODE, {
        "status": "ready", "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
            "round-result", "work-results", "goal-mode-v1", "claude-goal-v1", "antigravity-goal-v1"],
    })
    response = start((app, client, assignments[1:]), count=1)
    assert response.status_code == 202, response.text
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == command["agent"]
    assert not command["state"].get("resume_session_id")
    finish(app, command, verdict, nativeGoalStatus=status)
    session = app.state.session_store.get_session(command["sessionId"])
    expected = "reported_done" if status == "reported" and verdict == "met" else "blocked"
    assert session["workOutcome"] == expected
    assert not app.state.registry.take_commands(NODE, TOKEN)


@pytest.mark.parametrize("world", ["antigravity", "opencode", "grok"], indirect=True)
def test_acp_without_goal_command_stays_on_relay_after_first_prompt(world):
    app, client, assignments = world
    app.state.registry.update_status(NODE, {
        "status": "ready", "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
            "round-result", "work-results", "goal-mode-v1", "antigravity-goal-v1", "opencode-goal-v1", "grok-goal-v1"],
    })
    assert start((app, client, assignments[1:]), count=1).status_code == 202
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == command["agent"]
    finish(app, command, "revise", nativeGoalStatus="relay")
    next_goal = take(app)["state"]["goal_mode"]
    assert next_goal["driver"] == "relay"
    assert next_goal["iteration"] == 2


@pytest.mark.parametrize("world", ["opencode", "grok"], indirect=True)
@pytest.mark.parametrize("status,verdict,expected", [
    ("complete", None, "reported_done"),
    ("complete", "met", "reported_done"),
    ("complete", "revise", "blocked"),
    ("paused", "met", "blocked"),
    ("budgetLimited", None, "blocked"),
    ("reported", "met", "blocked"),
    (None, None, "blocked"),
])
def test_acp_native_requires_a_terminal_goal_update(world, status, verdict, expected):
    app, client, assignments = world
    app.state.registry.update_status(NODE, {
        "status": "ready", "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
            "round-result", "work-results", "goal-mode-v1", "opencode-goal-v1", "grok-goal-v1"],
    })
    assert start((app, client, assignments[1:]), count=1).status_code == 202
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == command["agent"]
    if verdict:
        finish(app, command, verdict, nativeGoalStatus=status)
    else:
        finish(app, command, roundResult=None, nativeGoalStatus=status)
    session = app.state.session_store.get_session(command["sessionId"])
    assert session["workOutcome"] == expected
    if expected == "reported_done":
        assert session["agentRuns"][-1]["workResult"]["goalDecision"]["source"] == command["agent"]
    assert not app.state.registry.take_commands(NODE, TOKEN)


def test_image_goal_preserves_attachment_on_relay_instead_of_starting_native(world):
    from test_thread_attachments import PNG

    app, client, assignments = world
    image = client.post("/api/v1/thread-attachments", content=PNG, headers={"Content-Type": "image/png"}).json()
    response = client.post("/api/v1/agent-runs", json={
        "taskGoal": "Match the export screenshot", "assignments": assignments[:1],
        "goalMode": {"criteria": ["CSV matches screenshot"]}, "attachmentIds": [image["id"]],
    })
    assert response.status_code == 202, response.text
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == "relay"
    assert command["attachments"] == [image]


def test_native_requires_one_codex_and_confirmed_result(world):
    app, _, _ = world
    for bad in ({"solo": True}, {"native": True}, {"maxRounds": True}, {"criteria": []}):
        assert start(world, **bad).status_code == 400
    assert start(world, count=1).status_code == 202
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == "codex"
    finish(app, command, "met")
    assert app.state.session_store.get_session(command["sessionId"])["workOutcome"] == "blocked"


def test_native_completion_without_optional_work_report(world):
    app, _, _ = world
    assert start(world, count=1).status_code == 202
    command = take(app)
    finish(app, command, roundResult=None, nativeGoalStatus="complete")
    session = app.state.session_store.get_session(command["sessionId"])
    assert session["workOutcome"] == "reported_done"
    assert session["agentRuns"][-1]["workResult"]["goalDecision"]["source"] == "codex"
    assert not app.state.registry.take_commands(NODE, TOKEN)


@pytest.mark.parametrize("changed", [False, True])
def test_repeat_requires_changed_evidence(world, changed):
    app, _, _ = world
    assert start(world, maxRounds=3).status_code == 202
    for iteration in (1, 2):
        finish(app, take(app))
        check = take(app)
        finish(app, check, "revise", evidence="test B" if iteration == 2 and changed else "test A")
    if changed:
        assert take(app)["state"]["goal_mode"]["iteration"] == 3
    else:
        session = app.state.session_store.get_session(check["sessionId"])
        assert session["workOutcome"] == "blocked"
        assert not app.state.registry.take_commands(NODE, TOKEN)


def test_stop_wins_over_late_revision(world):
    app, client, _ = world
    assert start(world).status_code == 202
    finish(app, take(app))
    check = take(app)
    sid = check["sessionId"]
    assert client.post(f"/api/v1/threads/{sid}/cancellations", json={}).status_code == 202
    finish(app, check, "revise")
    session = app.state.session_store.get_session(sid)
    assert session["status"] == "cancelled"
    assert session["activeRoundId"] == session["collaborationRounds"][-1]["roundId"]
    assert len(session["collaborationRounds"]) == 1
    assert not any(c["type"] == "run.start" for c in app.state.registry.take_commands(NODE, TOKEN))


def test_team_lead_reviews_every_iteration(world):
    app, client, agents = world
    lead, member = [a["agentId"] for a in agents]
    team = _setup_admin_client(client).post("/api/v1/admin/teams", json={
        "ownerUserId": ALICE, "name": "Delivery", "leadAgentId": lead, "memberAgentIds": [lead, member],
    }).json()["team"]
    app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
    _login(client, "alice")
    response = client.post("/api/v1/agent-runs", json={
        "taskGoal": "Fix CSV", "teamId": team["id"],
        "goalMode": {"criteria": ["Empty table exports"], "maxRounds": 2},
    })
    assert response.status_code == 202, response.text
    for i in (1, 2):
        start_command = take(app)
        assert start_command["logicalAgentId"] == lead
        assert start_command["state"]["goal_mode"]["iteration"] == i
        assert not start_command["state"]["goal_mode"]["evaluate"]
        finish(app, start_command, roundResult={
            "status": "done", "runId": start_command["runId"],
            "work": {"status": "done", "evidence": ["Plan"], "plan": [{
                "agentId": member, "objective": "Check export",
                "acceptanceCriteria": ["Empty table"], "expectedOutputs": ["CSV test results"],
            }]},
        })
        worker = take(app)
        assert worker["logicalAgentId"] == member
        finish(app, worker)
        final = take(app)
        assert final["logicalAgentId"] == lead
        assert final["state"]["goal_mode"]["evaluate"]
        finish(app, final, "revise" if i == 1 else "met")
    assert app.state.session_store.get_session(final["sessionId"])["workOutcome"] == "reported_done"


def test_thread_message_retries_freeze_criteria_and_budget(world):
    app, client, assignments = world
    assert start(world, count=1).status_code == 202
    command = take(app)
    assert command["state"]["goal_mode"]["driver"] == "codex"
    finish(app, command, roundResult=None, nativeGoalStatus="complete")
    path = f'/api/v1/threads/{command["sessionId"]}/messages'
    message = {
        "text": "Check CSV again", "intent": "accomplish", "addressAgentIds": [a["agentId"] for a in assignments],
        "userMessageId": "evt_goal_retry", "idempotencyKey": "evt_goal_retry",
        "goalMode": {"criteria": ["Check quoting"]},
    }
    for _ in range(2):
        response = client.post(path, json=message)
        assert response.is_success, response.text
    assert client.post(path, json={**message, "goalMode": {"criteria": ["Changed"]}}).status_code == 409
    next_command = take(app)
    goal = next_command["state"]["goal_mode"]
    assert goal["driver"] == "relay"
    assert goal["criteria"] == ["Check quoting"]
    assert goal["goalId"] != command["state"]["goal_mode"]["goalId"]
    assert goal["iteration"] == 1


def test_unreported_required_work_cannot_be_accepted_by_final_agent(world):
    app, _, _ = world
    assert start(world).is_success
    finish(app, take(app), roundResult=None)
    check = take(app)
    finish(app, check, "met")
    assert app.state.session_store.get_session(check["sessionId"])["workOutcome"] == "blocked"


def test_native_budget_limit_does_not_start_relay_round(world):
    app, _, _ = world
    assert start(world, count=1).is_success
    command = take(app)
    finish(app, command, roundResult=None, nativeGoalStatus="budgetLimited")
    session = app.state.session_store.get_session(command["sessionId"])
    assert "Usage limit reached" in session["inputQuestion"]
    assert "Codex" not in session["inputQuestion"]
    assert session["workOutcome"] == "blocked"
    assert not app.state.registry.take_commands(NODE, TOKEN)


def test_old_daemon_supports_ordinary_work_but_rejects_goals(world):
    app, client, assignments = world
    app.state.registry.update_status(NODE, {
        "status": "ready", "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
                                           "round-result", "work-results"],
    })
    assert start(world).json()["detail"]["code"] == "goal_mode_unavailable"
    assert not app.state.registry.take_commands(NODE, TOKEN)
    response = client.post("/api/v1/agent-runs", json={"taskGoal": "Check exports", "assignments": assignments})
    assert response.is_success, response.text
    assert response.json()["status"] != "failed", response.json().get("finalOutcome")
    assert "goal_mode" not in take(app)["state"]


def test_stale_check_does_not_confirm_current_iteration(world):
    app, _, _ = world
    assert start(world).is_success
    finish(app, take(app))
    check = take(app)
    finish(app, check, roundResult={
        "status": "done", "runId": check["runId"],
        "work": {"status": "done", "evidence": ["older export"], "goalDecision": {
            "version": 1, "goalId": check["state"]["goal_mode"]["goalId"], "iteration": 2,
            "runId": check["runId"], "verdict": "met",
            "checks": [{"id": "c1", "state": "met", "refs": [check["runId"]]}],
        }},
    })
    session = app.state.session_store.get_session(check["sessionId"])
    assert session["workOutcome"] == "blocked"
    assert "goalDecision" not in session["agentRuns"][-1]["workResult"]
    assert not app.state.registry.take_commands(NODE, TOKEN)


def test_required_skill_follows_each_addressed_agent_across_goal_rounds(world):
    from test_skill_routes import publish

    app, client, assignments = world
    skill = publish(client)
    for item in assignments:
        assert client.post(f"/api/v1/skills/{skill['id']}/assignments", json={
            "targetType": "agent", "targetId": item["agentId"], "mode": "optional", "invocation": "explicit",
        }).is_success
    response = client.post("/api/v1/agent-runs", json={
        "taskGoal": "@Developer @Tester $review Fix CSV", "assignments": assignments,
        "goalMode": {"criteria": ["Fix CSV"], "maxRounds": 2},
    })
    assert response.status_code == 202, response.text
    for iteration in (1, 2):
        for assignment in assignments:
            command = take(app)
            assert command["logicalAgentId"] == assignment["agentId"]
            assert command["state"]["goal_mode"]["criteria"] == ["Fix CSV"]
            [required] = command["skills"]["skills"]
            assert (required["slug"], required["assignmentMode"]) == ("review", "required")
            if command["state"]["goal_mode"]["evaluate"]:
                finish(app, command, "revise" if iteration == 1 else "met")
            else:
                finish(app, command)
    assert not app.state.registry.take_commands(NODE, TOKEN)
