import json

import pytest
import test_project_setup_api as setup

setup_env = setup.setup_env


def start(env, limit=2, arbiter=None, expected=202):
    app, client, node, _, first, second = env
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "automation-report"],
        "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })
    thread = client.post("/api/v1/threads", json={"taskGoal": "choose"}).json()["id"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "@Planner choose", "intent": "discuss", "addressAgentIds": [first["id"], second["id"]],
        "deliberation": {"arbiterAgentId": arbiter or first["id"], "maxRounds": limit},
    })
    assert response.status_code == expected, response.text
    return thread


@pytest.mark.parametrize("status", ["consensus", "decided", "unresolved"])
def test_discussion(setup_env, status):
    app, client, node, _, first, second = setup_env
    thread = start(setup_env)
    for count in range(2 if status == "unresolved" else 1):
        for agent in (first, second):
            cmd = setup._take_command(app, node)
            assert cmd["logicalAgentId"] == agent["id"]
            assert cmd["state"]["automation_report"]
            assert "private-proof" not in json.dumps(cmd)
            assert "prior_agent_bridge" not in cmd["state"]
            position = "B" if agent == second and status != "consensus" else "A"
            setup._complete(app, node, cmd, thread, agent_log=json.dumps({
                "position": position, "evidence": f"private-proof{position}-{count}", "hidden": "exclude-me",
            }))
        cmd = setup._take_command(app, node)
        assert cmd["logicalAgentId"] == first["id"]
        assert cmd["state"]["task_goal"].count("private-proof") == 2
        assert f"{count+1}/2" in cmd["taskGoal"]
        answer = json.dumps({"status": status, "disagreement": "none" if status == "consensus" else "B costs less",
                             "recommendation": "A", "rationale": "better reliability"})
        setup._complete(app, node, cmd, thread, agent_log=json.dumps({
            "type": "item.completed", "item": {"type": "agent_message", "text": answer},
        }))
    session = app.state.session_store.get_session(thread)
    assert session["collaborationRounds"][-1]["deliberation"]["arbiterAgentId"] == first["id"]
    assert bool(session.get("inputQuestion")) == (status == "unresolved")
    url = f"/api/v1/threads/{thread}/deliberations/{session['activeRoundId']}/export"
    response = client.get(url)
    assert response.status_code == 200, response.text
    assert "attachment" in response.headers["content-disposition"]
    assert "exclude-me" not in response.text
    report = response.json()
    assert report["topic"] == "@Planner choose"
    assert report["arbiterAgentId"] == first["id"]
    assert len(report["rounds"]) == count + 1
    for i, ballot in enumerate(report["rounds"], 1):
        assert ballot["round"] == i and ballot["complete"]
        assert ballot["submissions"][0]["name"] == "Planner"
        assert ballot["submissions"][0]["evidence"] == f"private-proofA-{i-1}"
        assert ballot["submissions"][1]["agentId"] == second["id"]
        assert ballot["decision"]["status"] == status
        assert ballot["decision"]["rationale"] == "better reliability"
        assert client.get(url, params={"ballot": i}).json()["rounds"] == [ballot]
    assert client.get(url, params={"ballot": count + 2}).status_code == 404
    assert client.get(url, params={"ballot": 0}).status_code == 404
    assert client.get(url.replace(session["activeRoundId"], "unknown")).status_code == 404
    assert session["status"] == "completed"
    assert "better reliability" in session["finalOutcome"], session["finalOutcome"]
    assert ("B costs less" in session["finalOutcome"]) == (status != "consensus")
    assert (session["workOutcome"] == "blocked") == (status == "unresolved")
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


@pytest.mark.parametrize(("limit", "arbiter"), [(0, None), (True, None), (6, None), (1, "not-a-member")])
def test_invalid_settings_never_dispatch(setup_env, limit, arbiter):
    app, _, node, *_ = setup_env
    start(setup_env, limit, arbiter, expected=400)
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


@pytest.mark.parametrize("exit_code", [0, 1])
def test_missing_evidence_escalates_without_synthesis(setup_env, exit_code):
    app, _, node, *_ = setup_env
    thread = start(setup_env)
    cmd = setup._take_command(app, node)
    setup._complete(app, node, cmd, thread, agent_log='{"position":"A"}', exit_code=exit_code)
    session = app.state.session_store.get_session(thread)
    assert session["workOutcome"] == "blocked"
    assert "负责人" in session["inputQuestion"]
    url = f"/api/v1/threads/{thread}/deliberations/{session['activeRoundId']}/export"
    [ballot] = setup_env[1].get(url).json()["rounds"]
    assert not ballot["complete"] and ballot["decision"] is None
    assert ballot["submissions"][0]["unavailable"]
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


@pytest.mark.parametrize("bad_status", ["decided", "execute"])
def test_invalid_verdict_waits_for_owner(setup_env, bad_status):
    app, _, node, *_ = setup_env
    thread = start(setup_env)
    for position in ("A", "B"):
        cmd = setup._take_command(app, node)
        setup._complete(app, node, cmd, thread, agent_log=json.dumps({"position": position, "evidence": "observed"}))
    cmd = setup._take_command(app, node)
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({
        "status": bad_status, "recommendation": "act", "disagreement": "split",
        "rationale": " " if bad_status == "decided" else "why",
    }))
    session = app.state.session_store.get_session(thread)
    assert session["workOutcome"] == "blocked" and session["inputQuestion"]
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_discussion_export_stays_with_its_thread_and_ballot(setup_env):
    app, client, node, _, first, second = setup_env
    thread = start(setup_env)
    base = f"/api/v1/threads/{thread}"
    plan = app.state.session_store.get_session_header(thread)["activeRoundId"]
    url = f"{base}/deliberations/{plan}/export"
    assert client.get(url).status_code == 409
    for topic in ("初次讨论", "再次讨论"):
        if topic == "再次讨论":
            response = client.post(f"{base}/messages", json={
                "text": topic, "intent": "discuss", "addressAgentIds": [first["id"], second["id"]],
                "deliberation": {"arbiterAgentId": second["id"], "maxRounds": 1},
            })
            assert response.status_code == 202, response.text
        for answer in ({"position": "甲", "evidence": topic}, {"position": "乙", "evidence": "成本较低"},
                       {"status": "decided", "disagreement": "成本", "recommendation": "甲", "rationale": "可靠性更高"}):
            setup._complete(app, node, setup._take_command(app, node), thread, agent_log=json.dumps(answer))
    original = client.get(url).json()
    assert original["rounds"][0]["submissions"][0]["evidence"] == "初次讨论"
    assert original["rounds"][0]["decision"]["rationale"] == "可靠性更高"
    assert "再次讨论" not in json.dumps(original, ensure_ascii=False)
    assert len(original["rounds"]) == 1
    client.post("/api/v1/auth/logout")
    assert client.get(url).status_code == 401
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    assert client.post("/api/v1/admin/users", json={
        "userId": "bob", "username": "bob", "email": "bob@example.com", "password": "userpass", "displayName": "Bob",
    }).status_code == 201
    assert client.post("/api/v1/auth/login", json={"username": "bob", "password": "userpass"}).status_code == 200
    assert client.get(url).status_code == 403
