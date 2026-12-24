import json

import pytest
import test_project_setup_api as setup

setup_env = setup.setup_env


def register_legacy_node(app, node, slots):
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude", "opencode", "antigravity"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "automation-report"],
        "maxConcurrentRuns": slots, "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })


def start(env, limit=2, arbiter=None, expected=202, mode=None, team_id=None, slots=1, team_agents=None, extra=()):
    app, client, node, _, first, second = env
    register_legacy_node(app, node, slots)
    thread = client.post("/api/v1/threads", json={"taskGoal": "choose"}).json()["id"]
    response = client.post(f"/api/v1/threads/{thread}/messages", json={
        "text": "@Planner choose", "intent": "discuss",
        **({"addressTeamId": team_id} if team_id else {"addressAgentIds": [first["id"], second["id"], *extra]}),
        "deliberation": {"arbiterAgentId": arbiter or first["id"], "maxRounds": limit, **({"mode": mode} if mode else {}),
                         **({"teamAgentIds": team_agents} if team_agents is not None else {})},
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
            command = setup._take_command(app, node)
            if topic == "再次讨论":
                prompt = command["state"]["task_goal"]
                assert "可靠性更高" in prompt and "@Planner choose" in prompt
                assert "初次讨论" not in prompt
            setup._complete(app, node, command, thread, agent_log=json.dumps(answer))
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


def test_open_discussion_shares_replies_and_honors_pause(setup_env):
    app, client, node, _, first, second = setup_env
    thread = start(setup_env, mode="open")
    store = app.state.session_store
    plan = store.get_session_header(thread)["collaborationRounds"][-1]
    url = f"/api/v1/threads/{thread}/deliberations/{plan['roundId']}"
    assert client.put(url + "/pause", json={"paused": "false"}).status_code == 400
    assert client.put(url.replace(plan["roundId"], "other") + "/pause", json={"paused": True}).status_code == 409
    for i, agent in enumerate((first, second, first, second)):
        cmd = setup._take_command(app, node)
        assert cmd["logicalAgentId"] == agent["id"]
        prompt = cmd["state"]["task_goal"]
        assert cmd["state"]["automation_report"] and "prior_agent_bridge" not in cmd["state"]
        assert prompt.count("proof-") == i
        assert "Planner" in prompt and "private-extra" not in prompt
        if i == 1:
            assert client.put(url + "/pause", json={"paused": True}).status_code == 200
        setup._complete(app, node, cmd, thread, agent_log=json.dumps({
            "position": f"view {i}", "evidence": f"proof-{i}", "other": "private-extra",
        }))
        if i == 1:
            app.state.registry.reap_stale_runs()
            assert store.get_session_header(thread)["discussionPaused"]
            daemon = app.state.registry.daemon_store
            active = daemon.active_run_request_for_session_any_node(thread)
            assert daemon.claim_run_request_dispatch(active["id"], "stale", 10) is None
            assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
            assert client.put(url + "/pause", json={"paused": False}).status_code == 200
    cmd = setup._take_command(app, node)
    assert cmd["state"]["task_goal"].count("proof-") == 4
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({
        "status": "unresolved", "disagreement": "cost", "recommendation": "measure", "rationale": "uncertain",
    }))
    assert store.get_session_header(thread)["workOutcome"] == "blocked"
    assert client.put(url + "/pause", json={"paused": False}).status_code == 409
    [result] = client.get(url + "/export").json()["rounds"]
    assert result["complete"]
    assert [s["stage"] for s in result["submissions"]] == ["opening", "opening", "reply", "reply"]


@pytest.mark.parametrize(("mode", "limit"), [("unknown", 2), ("open", 1), ("open", 3)])
def test_reject_invalid_open_discussion(setup_env, mode, limit):
    start(setup_env, mode=mode, limit=limit, expected=400)


def test_stop_paused_team_discussion(setup_env):
    app, client, node, _, first, second = setup_env
    team = client.post("/api/v1/teams", json={
        "name": "Crew", "leadAgentId": first["id"], "memberAgentIds": [first["id"], second["id"]],
    })
    assert team.status_code == 201, team.text
    team_id = team.json()["team"]["id"]
    start(setup_env, mode="open", team_id=team_id, team_agents=[first["id"], "replaced"], expected=409)
    thread = start(setup_env, mode="open", team_id=team_id, team_agents=[first["id"], second["id"]])
    base = f"/api/v1/threads/{thread}"
    plan = app.state.session_store.get_session_header(thread)["collaborationRounds"][-1]
    assert len(plan["assignments"]) == 5
    url = f"{base}/deliberations/{plan['roundId']}/pause"
    assert client.put(url, json={"paused": True}).status_code == 200
    setup._complete(app, node, setup._take_command(app, node), thread,
                    agent_log=json.dumps({"position": "A", "evidence": "sample"}))
    assert client.post(base + "/cancellations", json={}).status_code == 202
    assert client.put(url, json={"paused": False}).status_code == 409
    app.state.registry.reap_stale_runs()
    assert not app.state.registry.daemon_store.active_run_request_for_session_any_node(thread)


def test_openings_take_turns_with_spare_capacity(setup_env):
    app, client, node, _, first, second = setup_env
    thread = start(setup_env, mode="open", slots=2)
    commands = client.get(
        f"/api/v1/daemon-nodes/{node['id']}/commands?leaseMode=explicit&leaseSeconds=10",
        headers={"Authorization": f"Bearer token_{node['id']}"},
    ).json()["commands"]
    [cmd] = commands
    assert cmd["logicalAgentId"] == first["id"]
    assert cmd["state"]["automation_report"]
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({"position": "A", "evidence": "proof"}))
    cmd = setup._take_command(app, node)
    assert cmd["logicalAgentId"] == second["id"]
    assert "proof" in cmd["state"]["task_goal"]
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({"position": "B", "evidence": "cost"}))
    reply = setup._take_command(app, node)
    positions = json.loads(reply["state"]["task_goal"].splitlines()[-1])["positions"]
    assert [p["agentId"] for p in positions] == [first["id"], second["id"]]


def test_discussion_rejects_action_retry(setup_env):
    app, client, node, _, first, second = setup_env
    thread = start(setup_env, mode="open")
    for i in range(5):
        cmd = setup._take_command(app, node)
        assert cmd["state"]["automation_report"]
        setup._complete(
            app,
            node,
            cmd,
            thread,
            agent_log=json.dumps(
                {"position": "a", "evidence": "b"}
                if i < 4
                else {"recommendation": "a", "status": "consensus", "disagreement": "none", "rationale": "b"}
            ),
        )
    result = client.post(
        f"/api/v1/threads/{thread}/recoveries", json={"kind": "rerun", "targetAgentId": first["id"]}
    )
    assert result.status_code == 409
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_prepared_discussion_respects_pause(setup_env, monkeypatch):
    app, client, node, _, first, second = setup_env
    registry = app.state.registry
    with monkeypatch.context() as m:
        m.setattr(
            registry, "activate_run_request", lambda rid, *a, **kw: registry.daemon_store.get_run_request(rid)
        )
        thread = start(setup_env, mode="open")
    plan = app.state.session_store.get_session_header(thread)["collaborationRounds"][-1]
    result = client.put(
        f"/api/v1/threads/{thread}/deliberations/{plan['roundId']}/pause", json={"paused": True}
    )
    registry.reap_stale_runs()
    cmds = registry.take_commands(node["id"], f"token_{node['id']}")
    assert len(cmds) == 0
    assert result.status_code == 200
    url = f"/api/v1/threads/{thread}/deliberations/{plan['roundId']}/pause"
    assert client.put(url, json={"paused": False}).status_code == 200
    assert setup._take_command(app, node)["state"]["automation_report"]


def test_resume_respects_retry_delay(setup_env, monkeypatch):
    app, client, node, *_ = setup_env
    registry = app.state.registry
    thread = start(setup_env, mode="open")
    plan = app.state.session_store.get_session_header(thread)["collaborationRounds"][-1]
    url = f"/api/v1/threads/{thread}/deliberations/{plan['roundId']}/pause"
    assert client.put(url, json={"paused": True}).status_code == 200
    setup._complete(app, node, setup._take_command(app, node), thread,
                    agent_log=json.dumps({"position": "A", "evidence": "test"}))
    store = registry.daemon_store
    request = store.active_run_request_for_session_any_node(thread)
    store.update_run_request(request["id"], {"state": {
        **request["state"], "_relay_follow_up_failure": {"index": 1, "retryAt": "2099-01-01T00:00:00Z"},
    }})
    assert client.put(url, json={"paused": False}).status_code == 200
    monkeypatch.setattr(registry, "resume_discussion", lambda *_: pytest.fail("duplicate resume"))
    assert client.put(url, json={"paused": False}).status_code == 200
    assert not registry.take_commands(node["id"], f"token_{node['id']}")


@pytest.mark.parametrize("route", ["decisions", "cancellations"])
def test_stop_during_first_opening(setup_env, route):
    app, client, node, *_ = setup_env
    registry = app.state.registry
    thread = start(setup_env, mode="open", slots=2)
    token = f"token_{node['id']}"
    starts = registry.take_commands(node["id"], token)
    assert len(starts) == 1
    response = client.post(f"/api/v1/threads/{thread}/{route}", json={"kind": "cancel"})
    assert response.is_success, response.text
    cancellations = registry.take_commands(node["id"], token)
    assert len(cancellations) == 1
    assert {cmd["runId"] for cmd in starts} == {cmd["runId"] for cmd in cancellations}


@pytest.mark.parametrize("refused_index", [0, 4])
def test_refused_opening_and_summary_are_excluded_from_export(setup_env, refused_index):
    app, client, node, *_ = setup_env
    registry = app.state.registry
    thread = start(setup_env, mode="open")
    for index in range(5):
        cmd = setup._take_command(app, node)
        if index == refused_index:
            registry.handle_event(node["id"], {
                "type": "run.failed", "commandId": cmd["id"], "sessionId": thread,
                "runId": cmd["runId"], "agent": cmd["agent"], "leaseId": cmd["leaseId"],
                "exitCode": 1, "error": "Capacity unavailable", "admissionRejected": "computer-capacity",
            }, f"token_{node['id']}")
            registry.reap_stale_runs()
            cmd = setup._take_command(app, node)
        answer = {"position": "A", "evidence": "proof"} if index < 4 else {
            "status": "consensus", "disagreement": "none", "recommendation": "A", "rationale": "verified",
        }
        setup._complete(app, node, cmd, thread, agent_log=json.dumps(answer))
    plan = app.state.session_store.get_session_header(thread)["collaborationRounds"][-1]
    report = client.get(f"/api/v1/threads/{thread}/deliberations/{plan['roundId']}/export").json()
    [ballot] = report["rounds"]
    assert ballot["complete"] and len(ballot["submissions"]) == 4


def test_paused_discussion_holds_next_speaker(setup_env):
    app, client, node, *_ = setup_env
    client.post("/api/v1/auth/logout")
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    third = setup._agent(client, app, node, "Reviewer", "codex")
    setup._login_alice(client)
    thread = start(setup_env, mode="open", slots=2, extra=[third["id"]])
    plan = app.state.session_store.get_session_header(thread)["collaborationRounds"][-1]
    pause = f"/api/v1/threads/{thread}/deliberations/{plan['roundId']}/pause"
    registry = app.state.registry
    starts = registry.take_commands(node["id"], f"token_{node['id']}")
    assert len(starts) == 1
    assert client.put(pause, json={"paused": True}).is_success
    for cmd in starts:
        setup._complete(app, node, cmd, thread, agent_log=json.dumps({"position": "A", "evidence": "proof"}))
    registry.reap_stale_runs()
    assert not registry.take_commands(node["id"], f"token_{node['id']}")
    assert client.put(pause, json={"paused": False}).is_success
    middle = setup._take_command(app, node)
    assert "proof" in middle["state"]["task_goal"]
    setup._complete(app, node, middle, thread, agent_log=json.dumps({"position": "B", "evidence": "cost"}))
    last = setup._take_command(app, node)
    assert last["logicalAgentId"] == third["id"]
    assert "proof" in last["state"]["task_goal"]
    setup._complete(app, node, last, thread, agent_log="invalid opening")
    assert app.state.session_store.get_session_header(thread)["workOutcome"] == "blocked"
    assert not registry.take_commands(node["id"], f"token_{node['id']}")


@pytest.mark.parametrize("new", [False, True])
def test_plain_mentions_start_autonomous_chat(setup_env, new):
    app, client, node, _, first, second = setup_env
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "automation-report"],
        "maxConcurrentRuns": 2, "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })
    topic = "@Planner @Builder What should we build?"
    if new:
        response = client.post("/api/v1/agent-runs", json={
            "taskGoal": topic, "mode": "ask", "daemonNodeId": node["id"],
            "assignments": [{"agentId": first["id"]}, {"agentId": second["id"]}],
        })
    else:
        thread = client.post("/api/v1/threads", json={"taskGoal": "choose"}).json()["id"]
        response = client.post(f"/api/v1/threads/{thread}/messages", json={"text": topic})
    assert response.status_code == 202, response.text
    thread = response.json()["id"]
    for index, (agent, reply) in enumerate([
        (first, "@Builder Could we cache this?"),
        (second, "@Planner How long should we cache it?"), (first, "Ten minutes."),
    ]):
        cmd = setup._take_command(app, node)
        assert cmd["logicalAgentId"] == agent["id"]
        assert cmd["state"]["automation_report"]
        data = json.loads(cmd["state"]["task_goal"].splitlines()[-1])
        assert len(data["messages"]) == index
        if index:
            assert data["messages"][0] == {"speaker": "Planner", "text": "@Builder Could we cache this?"}
        assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
        setup._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": reply}))
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    detail = client.get(f"/api/v1/threads/{thread}").json()
    assert detail["status"] == "completed"
    assert detail["discussionEnd"] == {
        "roundId": detail["activeRoundId"], "reason": "natural", "unanswered": [],
    }


@pytest.mark.parametrize("timing", ["running", "pausing", "paused", "recovery", "last_turn"])
def test_owner_can_invite_a_peer_during_chat(setup_env, timing, monkeypatch):
    import asyncio

    from relay.collaboration.thread_queue.dispatcher import ThreadQueueDispatcher

    app, client, node, _, first, second = setup_env
    client.post("/api/v1/auth/logout")
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    third = setup._agent(client, app, node, "Reviewer", "codex")
    setup._login_alice(client)
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "automation-report"],
        "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })
    thread = client.post("/api/v1/threads", json={"taskGoal": "choose"}).json()["id"]
    base = f"/api/v1/threads/{thread}"
    assert client.post(base + "/messages", json={"text": "@Planner @Builder Ideas?"}).is_success
    cmd = setup._take_command(app, node)
    log = json.dumps({"type": "result", "result": "@Builder Any thoughts?"})
    if timing == "last_turn":
        setup._complete(app, node, cmd, thread, agent_log=log)
        cmd = setup._take_command(app, node)
        log = json.dumps({"type": "result", "result": "Yes."})
    if timing != "running":
        plan = app.state.session_store.get_session_header(thread)["collaborationRounds"][-1]
        pause = f"{base}/deliberations/{plan['roundId']}/pause"
        assert client.put(pause, json={"paused": True}).is_success
    if timing in ("paused", "recovery"):
        setup._complete(app, node, cmd, thread, agent_log=log)
    queued = client.post(base + "/queue", json={"action": "enqueue", "id": "invite", "text": "@Reviewer Join us"})
    assert queued.json()["messages"][0]["addressAgentIds"] == [first["id"], second["id"], third["id"]]
    if timing not in ("paused", "recovery"):
        setup._complete(app, node, cmd, thread, agent_log=log)
    if timing != "running":
        registry = app.state.registry
        asyncio.run(ThreadQueueDispatcher(app.state.context).dispatch(thread))
        assert app.state.session_store.get_session_header(thread)["discussionPaused"]
        assert not registry.take_commands(node["id"], f"token_{node['id']}")
        if timing == "recovery":
            # Simulate a restart after the resume event, before immediate dispatch.
            with monkeypatch.context() as m:
                m.setattr(registry, "resume_discussion", lambda *_: None)
                assert client.put(pause, json={"paused": False}).is_success
            registry.reap_stale_runs()
        else:
            assert client.put(pause, json={"paused": False}).is_success
    asyncio.run(ThreadQueueDispatcher(app.state.context).dispatch(thread))
    cmd = setup._take_command(app, node)
    data = json.loads(cmd["state"]["task_goal"].splitlines()[-1])
    assert data["topic"] == "@Reviewer Join us"
    assert set(data["participants"]) == {"Planner", "Builder", "Reviewer"}
    assert "Any thoughts?" in str(data["thread"])
    session = app.state.session_store.get_session(thread)
    closed = [event["discussionEnd"] for event in session["events"] if event.get("discussionEnd")]
    assert closed[-1]["reason"] == ("natural" if timing == "last_turn" else "queued_message")
    assert closed[-1]["unanswered"] == ([] if timing == "last_turn" else ["@Builder Any thoughts?"])
    assert not session.get("discussionEnd")
    assert cmd["state"]["automation_report"]


def test_resume_older_discussion_waits_for_active_opening_and_shares_it(setup_env, monkeypatch):
    app, _, node, _, first, second = setup_env
    registry = app.state.registry
    store = registry.daemon_store
    with monkeypatch.context() as m:
        m.setattr(registry, "activate_run_request", lambda rid, *a, **kw: store.get_run_request(rid))
        thread = start(setup_env, mode="open", slots=2)
    parent = store.active_run_request_for_session_any_node(thread)
    store.update_run_request(parent["id"], {"state": {**parent["state"], "_relay_parallel_discussion": True}})
    step = parent["assignments"][0]
    child = store.create_run_request({
        "id": step["assignmentId"], "parentRequestId": parent["id"], "sessionId": thread,
        "nodeId": node["id"], "status": "running", "taskGoal": parent["taskGoal"],
        "assignments": [step], "state": parent["state"],
    })
    registry.activate_run_request(parent["id"])
    assert not registry.take_commands(node["id"], f"token_{node['id']}")
    position = {"agentId": first["id"], "stage": "opening", "position": "A", "evidence": "prior proof"}
    store.update_run_request(child["id"], {
        "status": "completed", "state": {"_relay_deliberation": {"positions": [position]}},
    })
    registry.activate_run_request(parent["id"])
    cmd = setup._take_command(app, node)
    assert cmd["logicalAgentId"] == second["id"]
    assert "prior proof" in cmd["state"]["task_goal"]
    assert not cmd.get("discussionOpening")


@pytest.mark.parametrize("runtime", ["opencode", "antigravity"])
def test_discussion_requires_extended_support_before_dispatch(setup_env, runtime):
    app, client, node, project, first, _ = setup_env
    client.post("/api/v1/auth/logout")
    assert client.post("/api/v1/auth/login", json={
        "username": "admin", "password": "kestrel-vault-7719",
    }).status_code == 200
    register_legacy_node(app, node, 1)
    second = setup._agent(client, app, node, "Discussant", runtime)
    setup._login_alice(client)
    start((app, client, node, project, first, second), expected=409)
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")


def test_chat_limit_and_on_demand_summary(setup_env):
    app, client, node, _, first, second = setup_env
    register_legacy_node(app, node, 1)
    thread = client.post("/api/v1/threads", json={"taskGoal": "choose"}).json()["id"]
    base = f"/api/v1/threads/{thread}"
    assert client.post(base + "/messages", json={"text": "@Planner @Builder Choose"}).status_code == 202
    for index in range(14):
        cmd = setup._take_command(app, node)
        reply = ("@Builder " if index % 2 == 0 else "@Planner ") + f"question {index}?"
        setup._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": reply}))
    detail = client.get(base).json()
    source = detail["activeRoundId"]
    assert detail["discussionEnd"] == {"roundId": source, "reason": "reply_limit", "unanswered": [reply]}
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    body = {"text": "Summarize", "intent": "discuss", "addressAgentIds": [first["id"]],
            "deliberation": {"summaryOfRoundId": source}}
    stale = {**body, "deliberation": {"summaryOfRoundId": "another-round"}}
    assert client.post(base + "/messages", json=stale).status_code == 409
    multiple = {**body, "addressAgentIds": [first["id"], second["id"]]}
    assert client.post(base + "/messages", json=multiple).status_code == 400
    response = client.post(base + "/messages", json=body)
    assert response.status_code == 202, response.text
    cmd = setup._take_command(app, node)
    assert cmd["state"]["automation_report"] and cmd["logicalAgentId"] == first["id"]
    context = json.loads(cmd["state"]["task_goal"].splitlines()[-1])
    assert len(context["messages"]) == 14
    assert context["messages"][0]["text"] == "@Builder question 0?"
    assert context["messages"][-1]["text"] == reply
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": ""}))
    failed = client.get(base).json()
    assert failed["workOutcome"] == "blocked" and not failed.get("discussionEnd")
    retry = client.post(base + "/messages", json=body)
    assert retry.status_code == 202, retry.text
    cmd = setup._take_command(app, node)
    assert json.loads(cmd["state"]["task_goal"].splitlines()[-1]) == context
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": "No agreement."}))
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    finished = client.get(base).json()
    assert finished["status"] == "completed" and not finished.get("discussionEnd")
    assert finished["finalOutcome"] == "No agreement."
    queued = client.post(base + "/queue", json={"action": "enqueue", "id": "follow", "text": "Discuss again"})
    assert queued.json()["messages"][0]["addressAgentIds"] == [first["id"], second["id"]]
    assert queued.json()["messages"][0]["intent"] == "discuss"


def test_stop_paused_chat_keeps_unanswered_mention(setup_env):
    app, client, node, *_ = setup_env
    register_legacy_node(app, node, 1)
    thread = client.post("/api/v1/threads", json={"taskGoal": "choose"}).json()["id"]
    base = f"/api/v1/threads/{thread}"
    response = client.post(base + "/messages", json={"text": "@Planner @Builder Choose"})
    source = response.json()["activeRoundId"]
    cmd = setup._take_command(app, node)
    assert client.put(f"{base}/deliberations/{source}/pause", json={"paused": True}).is_success
    reply = "@Builder What is the evidence?"
    setup._complete(app, node, cmd, thread, agent_log=json.dumps({"type": "result", "result": reply}))
    assert not client.get(base).json().get("discussionEnd")
    assert client.post(base + "/cancellations", json={}).status_code == 202
    stopped = client.get(base).json()
    assert stopped["status"] == "cancelled"
    assert stopped["discussionEnd"] == {"roundId": source, "reason": "stopped", "unanswered": [reply]}
