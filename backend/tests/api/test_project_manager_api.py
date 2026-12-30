"""Private Project Bots and legacy linked Agents.

It reads live project records and stages owner-applied changes; the owner
talks to it through the ordinary Thread message route.
"""
from datetime import datetime, timedelta

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import event
from relay.persistence.events import relay_event
import test_project_setup_api as setup_api
from test_project_setup_api import _take_command, _complete

setup_env = setup_api.setup_env


def _ready(app, node, *, tools=True, setup=False, reader=True, max_runs=None):
    app.state.registry.register({
        "sandboxId": node["id"], "userId": node["userId"],
        "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"],
        "capabilities": ["workspace-scope", "thread-workspaces", "project-workspaces", "project-manager",
                         *(["project-manager-mcp"] if tools else []), *(["project-reader-mcp"] if reader else []),
                         *(["project-setup"] if setup else [])],
        "status": "ready", "workspacePath": "/workspace/relay",
        "workspaceId": node["workspaceId"],
        **({"maxConcurrentRuns": max_runs} if max_runs is not None else {}),
    })


def _assign(client, project, agent):
    current = client.get(f"/api/v1/projects/{project['id']}").json()["project"]
    response = client.put(f"/api/v1/projects/{project['id']}/manager", json={
        "agentId": agent["id"], "expectedVersion": current["version"],
    })
    assert response.status_code == 200, response.text
    return response.json()["project"]


@pytest.fixture
def managed_env(setup_env):
    """The owner gave the planner the manager role; nothing picks one for them."""
    app, client, node, project, planner, builder = setup_env
    return app, client, node, _assign(client, project, planner), planner, builder


def _say(client, thread_id, text, agent_id, key):
    return client.post(f"/api/v1/threads/{thread_id}/messages", json={
        "text": text, "intent": "accomplish", "addressAgentIds": [agent_id], "idempotencyKey": key,
    })


def _start(env, text="What should we do next?", key="manager-first"):
    app, client, node, project, *_ = env
    _ready(app, node)
    thread_id = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    holder = client.get(f"/api/v1/projects/{project['id']}").json()["project"]["managerAgentId"]
    response = _say(client, thread_id, text, holder, key)
    assert response.status_code == 202, response.text
    return {"threadId": thread_id}, _take_command(app, node)


def _tool(env, command, tool, arguments=None):
    app, _, node, *_ = env
    return TestClient(app).post(
        f"/api/v1/daemon-nodes/{node['id']}/project-manager/tools",
        headers={"Authorization": f"Bearer token_{node['id']}"},
        json={"commandId": command["id"], "leaseId": command["leaseId"],
              "tool": tool, "arguments": arguments or {}},
    )


def test_manager_read_never_assigns_the_role_or_writes(setup_env):
    app, client, _, project, *_ = setup_env
    url = f"/api/v1/projects/{project['id']}/manager"
    response = client.get(url)
    assert response.status_code == 200
    assert response.json()["manager"]["agentId"] is None
    assert response.json()["manager"]["reason"] == "manager_unconfigured"
    assert response.json()["manager"]["threadId"] is None
    assert not client.get(url).json()["manager"]["toolsAvailable"]
    assert app.state.project_store.get_project(project["id"])["version"] == project["version"]
    assert not app.state.session_store.list_sessions()
    assert client.post(f"{url}/conversation").status_code == 409


def test_each_manager_discussion_is_a_separate_project_thread(managed_env):
    app, client, node, project, planner, _ = managed_env
    result, command = _start(managed_env)
    assert command["state"]["project_manager"]["projectId"] == project["id"]
    assert command["logicalAgentId"] == planner["id"]
    assert not command.get("taskId")
    _complete(app, node, command, result["threadId"])
    transcript = client.get(f"/api/v1/threads/{result['threadId']}").json()
    assert transcript["title"] == "What should we do next?"
    assert any(event.get("text") == "What should we do next?" for event in transcript["events"])
    response = client.post(f"/api/v1/projects/{project['id']}/manager/conversation")
    assert response.status_code == 200, response.text
    new_thread_id = response.json()["threadId"]
    assert new_thread_id != result["threadId"]
    assert response.json()["agentId"] == planner["id"]
    new_thread = client.get(f"/api/v1/threads/{new_thread_id}").json()
    assert new_thread["projectId"] == project["id"]
    assert new_thread["projectLeadDiscussion"] is True
    summaries = client.get("/api/v1/threads", params={"view": "summary"}).json()["sessions"]
    assert next(row for row in summaries if row["id"] == new_thread_id)["projectLeadDiscussion"] is True
    assert new_thread["participantAgentIds"] == [planner["id"]]
    assert new_thread["title"] == f"{project['name']} · Project Bot"
    assert new_thread["taskGoal"] == ""
    assert not new_thread["agentRuns"]
    assert not any(event["type"] == "user.message" for event in new_thread["events"])
    assert {session["id"] for session in app.state.session_store.list_sessions()} == {result["threadId"], new_thread_id}
    assert app.state.project_store.get_project(project["id"])["version"] == project["version"]
    second = _say(client, result["threadId"], "And now?", planner["id"], "manager-second")
    assert second.status_code == 202, second.text
    assert client.get(f"/api/v1/threads/{result['threadId']}").json()["title"] == "What should we do next?"
    assert _take_command(app, node)["state"]["project_manager"]["agentId"] == planner["id"]


def test_lead_discussion_first_message_preserves_manual_title(managed_env):
    _, client, node, project, planner, _ = managed_env
    _ready(managed_env[0], node)
    thread_id = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    assert client.patch(f"/api/v1/threads/{thread_id}", json={"title": "My plan"}).status_code == 200
    assert _say(client, thread_id, "Discuss the roadmap", planner["id"], "named-first").status_code == 202
    assert client.get(f"/api/v1/threads/{thread_id}").json()["title"] == "My plan"


def test_compact_discussion_followup_never_loads_the_full_event_log(managed_env):
    app, client, node, _, planner, _ = managed_env
    discussion, command = _start(managed_env)
    thread_id = discussion["threadId"]
    store = app.state.session_store
    for _ in range(170):
        store.append_event(thread_id, relay_event("agent.output", thread_id, {
            "runId": command["runId"], "agent": "codex", "stream": "stdout", "text": "x" * 4096,
        }), hydrate_events=False)
    _complete(app, node, command, thread_id, agent_log="● Drafted the setup.")
    full_reads = []

    def observe(_conn, _cursor, statement, *_args):
        if (
            "SELECT session_events.payload" in statement
            and "ORDER BY session_events.sequence" in statement
            and "session_events.type IN" not in statement
            and "LIMIT" not in statement
        ):
            full_reads.append(statement)

    event.listen(store.engine, "before_cursor_execute", observe)
    try:
        url = f"/api/v1/threads/{thread_id}/messages?view=compact"
        message = {"text": "And then?", "addressAgentIds": [planner["id"]], "idempotencyKey": "compact-followup"}
        response = client.post(url, json=message)
        retry = client.post(url, json=message)
    finally:
        event.remove(store.engine, "before_cursor_execute", observe)
    assert response.status_code == retry.status_code == 202, response.text
    snapshot = response.json()
    assert snapshot["eventStart"] > 0
    assert snapshot["eventStart"] + len(snapshot["events"]) == snapshot["eventCount"]
    assert retry.json()["events"] == snapshot["events"]
    history = _take_command(app, node)["state"]["prior_conversation"]
    assert "What should we do next?" in history
    assert "Drafted the setup." in history
    assert len(full_reads) == 0


def test_lead_discussion_title_is_bounded_and_in_summary(managed_env):
    _, client, _, _, _, _ = managed_env
    discussion, _ = _start(managed_env, text="  项目计划\n" + "长" * 100)
    title = "项目计划 " + "长" * 74 + "…"
    thread = client.get(f"/api/v1/threads/{discussion['threadId']}").json()
    assert thread["title"] == title
    summaries = client.get("/api/v1/threads", params={"view": "summary"}).json()["sessions"]
    assert next(row for row in summaries if row["id"] == discussion["threadId"])["title"] == title


@pytest.mark.parametrize("legacy", [False, True])
def test_lead_discussion_keeps_routing_to_the_role_after_handover(managed_env, legacy):
    app, client, node, project, former, successor = managed_env
    _join(managed_env, successor)
    if legacy:
        _ready(app, node)
        thread_id = app.state.session_store.create_session({
            "workspacePath": "", "workspaceLayout": "project", "workspaceSubpath": project["workspaceSubpath"],
            "ownerUserId": project["ownerUserId"], "computerId": project["computerId"], "projectId": project["id"],
            "title": "Renamed discussion", "taskGoal": "", "participants": ["human"],
        })["id"]
        response = _say(client, thread_id, "What should we do next?", former["id"], "legacy-first-turn")
        assert response.status_code == 202, response.text
        first = _take_command(app, node)
    else:
        discussion, first = _start(managed_env)
        thread_id = discussion["threadId"]
    _complete(app, node, first, thread_id)
    _assign(client, project, successor)

    response = client.post(f"/api/v1/threads/{thread_id}/messages", json={
        "text": "Continue planning", "intent": "discuss", "idempotencyKey": "lead-follow-up",
    })
    assert response.status_code == 202, response.text
    manifest = response.json()["collaborationRounds"][-1]
    assert [assignment["agentId"] for assignment in manifest["assignments"]] == [successor["id"]]
    command = _take_command(app, node)
    assert command["logicalAgentId"] == successor["id"]
    assert command["state"]["project_manager"]["agentId"] == successor["id"]
    assert "What should we do next?" in command["state"]["prior_conversation"]
    _complete(app, node, command, thread_id)
    thread = client.get(f"/api/v1/threads/{thread_id}").json()
    assert thread["projectLeadDiscussion"] is True
    assert thread["participantAgentIds"] == [former["id"], successor["id"]]
    assert any(event.get("text") == "What should we do next?" for event in thread["events"])

    response = _say(client, thread_id, "Check your previous plan", former["id"], "named-follow-up")
    assert response.status_code == 202, response.text
    command = _take_command(app, node)
    assert command["logicalAgentId"] == former["id"]
    assert "project_manager" not in command["state"]


def test_lead_assignment_keeps_lead_duties_out_of_member_responsibilities(managed_env):
    _, client, _, project, former, successor = managed_env
    added = _assign(client, project, successor)
    restored = _assign(client, project, former)
    for saved in (added, restored):
        member = next(m for m in saved["members"] if m["agentId"] == successor["id"])
        assert "coordinate its Agents" not in member["responsibilities"]


def test_live_tools_proposals_apply_once_in_backlog(managed_env):
    app, client, node, project, _, builder = managed_env
    _join(managed_env, builder)
    result, command = _start(managed_env)
    url = f"/api/v1/projects/{project['id']}/manager"
    task = client.post("/api/v1/tasks", json={"title": "Old title", "projectId": project["id"]}).json()
    read = _tool(managed_env, command, "tasks")
    assert read.status_code == 200, read.text
    assert read.json()["tasks"][0]["title"] == "Old title"
    reference = app.state.session_store.get_session(result["threadId"])["events"][-1]
    assert reference["type"] == "agent.tasks_referenced"
    assert reference["taskIds"] == [task["id"]] and reference["runId"] == command["runId"]
    notifier = app.state.context.control_plane_notifier
    key = f"thread-activity:{project['ownerUserId']}"
    with notifier.observe(key) as version:
        staged = _tool(managed_env, command, "propose", {"operations": [
            {"kind": "update", "taskId": task["id"], "fields": {"title": "New title", "priority": "high"}},
            {"kind": "create", "key": "build", "fields": {"title": "Build", "assignedAgentId": builder["id"]}, "afterTaskIds": [task["id"]]},
        ]})
        assert notifier.version(key) > version
    assert staged.status_code == 200, staged.text
    proposal = staged.json()["proposal"]
    assert client.get(f"/api/v1/tasks/{task['id']}").json()["title"] == "Old title"
    _complete(app, node, command, result["threadId"])
    applied = client.post(f"{url}/proposals/{proposal['id']}/apply", json={"idempotencyKey": "apply-one"})
    assert applied.status_code == 200, applied.text
    created = applied.json()["tasks"][1]
    assert created["status"] == "backlog"
    assert created["supervision"]["reason"] == "proposed"
    assert not created.get("createdByAgentId")
    assert created["prerequisiteTaskIds"] == [task["id"]]
    assert created["assignedAgentId"] == builder["id"]
    assert client.get(f"/api/v1/tasks/{task['id']}").json()["title"] == "New title"
    again = client.post(f"{url}/proposals/{proposal['id']}/apply", json={"idempotencyKey": "apply-one"})
    assert again.status_code == 200
    assert again.json() == applied.json()
    assert _tool(managed_env, command, "overview").status_code == 409


def test_stale_proposal_rolls_back_and_scope_cannot_be_forged(managed_env):
    app, client, _, project, *_ = managed_env
    _, command = _start(managed_env)
    task = client.post("/api/v1/tasks", json={"title": "One", "projectId": project["id"]}).json()
    staged = _tool(managed_env, command, "propose", {"operations": [
        {"kind": "create", "fields": {"title": "Must roll back"}},
        {"kind": "update", "taskId": task["id"], "fields": {"priority": "high"}},
    ]})
    assert staged.status_code == 200, staged.text
    client.patch(f"/api/v1/tasks/{task['id']}", json={"title": "Changed elsewhere"})
    response = client.post(f"/api/v1/projects/{project['id']}/manager/proposals/{staged.json()['proposal']['id']}/apply", json={"idempotencyKey": "stale"})
    assert response.status_code == 409
    assert all(t["title"] != "Must roll back" for t in client.get("/api/v1/tasks").json()["tasks"])
    assert _tool(managed_env, command, "task", {"taskId": "foreign"}).status_code == 404
    assert _tool(managed_env, command, "apply", {}).status_code == 400
    client.cookies.clear()
    assert client.get(f"/api/v1/projects/{project['id']}/manager").status_code == 401


def test_manager_configuration_is_stable_and_disabled_projects_are_read_only(managed_env):
    app, client, _, project, planner, builder = managed_env
    url = f"/api/v1/projects/{project['id']}/manager"
    initial = client.get(url).json()
    changed = client.put(url, json={"agentId": builder["id"], "expectedVersion": initial["project"]["version"]})
    assert changed.status_code == 200, changed.text
    assert changed.json()["manager"]["agentId"] == builder["id"]
    assert changed.json()["project"]["botAgentId"] == builder["id"]
    assert client.put(url, json={"agentId": planner["id"], "expectedVersion": initial["project"]["version"]}).status_code == 409
    current = changed.json()["project"]
    client.patch(f"/api/v1/projects/{project['id']}", json={"enabled": False, "expectedVersion": current["version"]})
    assert client.get(url).status_code == 200
    assert client.post(f"{url}/conversation").status_code == 409
    assert not app.state.session_store.list_sessions()


def test_foreign_project_and_node_tokens_never_grant_owner_apply(managed_env):
    app, client, node, project, *_ = managed_env
    _, command = _start(managed_env)
    staged = _tool(managed_env, command, "propose", {"operations": [{"kind":"create", "fields":{"title":"Private"}}]}).json()["proposal"]
    isolated = TestClient(app)
    url = f"/api/v1/projects/{project['id']}/manager"
    assert isolated.post(f"{url}/proposals/{staged['id']}/apply", headers={"Authorization":f"Bearer token_{node['id']}"}, json={"idempotencyKey":"unauthorized"}).status_code == 401
    isolated.post("/api/v1/auth/login", json={"username":"admin","password":"kestrel-vault-7719"})
    assert isolated.get(url).status_code == 403
    assert _tool(managed_env, command, "overview", {"projectId":"other"}).status_code == 403
    invalid_lease = {**command, "leaseId":"wrong"}
    assert _tool(managed_env, invalid_lease, "overview").status_code == 409


def test_pagination_activity_and_unconfigured_state(managed_env):
    app, client, _, project, planner, builder = managed_env
    _, command = _start(managed_env)
    for i in range(4):
        client.post("/api/v1/tasks", json={"title":f"Todo {i}","projectId":project["id"]})
    first = _tool(managed_env, command, "tasks", {"limit":2}).json()
    second = _tool(managed_env, command, "tasks", {"limit":2,"cursor":first["nextCursor"]}).json()
    assert first["total"] == second["total"] == 4
    assert len({task["id"] for task in first["tasks"] + second["tasks"]}) == 4
    activity = _tool(managed_env, command, "activity").json()
    assert len([item for item in activity["events"] if item.get("taskId")]) == 4
    page = _tool(managed_env, command, "activity", {"limit":2,"cutoff":activity["cutoff"]}).json()
    assert len(page["events"]) == page["nextCursor"] == 2
    assert _tool(managed_env, command, "tasks", {"limit":True}).status_code == 400
    assert _tool(managed_env, command, "task", {"taskId":{}}).status_code == 400
    for agent in [planner,builder]:
        app.state.agent_store.update_agent(agent["id"], {"enabled":False})
    data = client.get(f"/api/v1/projects/{project['id']}/manager").json()
    assert data["manager"]["agentId"] == planner["id"]
    assert data["manager"]["reason"] == "manager_agent_unavailable"


def test_selected_plan_missing_prerequisite_and_invalid_assignment_roll_back(managed_env):
    _, client, _, project, *_ = managed_env
    _, command = _start(managed_env)
    staged = _tool(managed_env, command, "propose", {"operations":[
        {"kind":"create","key":"first","fields":{"title":"First"}},
        {"kind":"create","key":"second","fields":{"title":"Second"},"after":["first"]},
    ]}).json()["proposal"]
    url = f"/api/v1/projects/{project['id']}/manager/proposals/{staged['id']}/apply"
    assert client.post(url, json={"idempotencyKey":"partial", "operationIds":["1"]}).status_code == 400
    assert client.get("/api/v1/tasks").json()["tasks"] == []
    result = client.post(url, json={"idempotencyKey":"first-only", "operationIds":["0"],"fields":{"0":{"title":"Edited first"}}})
    assert result.status_code == 200, result.text
    assert result.json()["tasks"][0]["title"] == "Edited first"
    assert client.post(url, json={"idempotencyKey":"first-only", "operationIds":["1"]}).status_code == 409


def test_existing_foreign_task_and_thread_are_inaccessible(managed_env, monkeypatch):
    _, client, node, project, *_ = managed_env
    started, command = _start(managed_env)
    other = client.post('/api/v1/projects', json={'name':'Other', 'daemonNodeId':node['id'], 'members':[]}).json()['project']
    private = client.post('/api/v1/tasks', json={'title':'Other private task','projectId':other['id']}).json()
    assert _tool(managed_env, command, 'task', {'taskId':private['id']}).status_code == 404
    staged = _tool(managed_env, command, "propose", {"operations": [
        {"kind": "create", "fields": {"title": "Local"}},
    ]}).json()["proposal"]
    response = client.post(f"/api/v1/projects/{project['id']}/manager/proposals/{staged['id']}/apply", json={
        "idempotencyKey": "cross-project", "dependencies": {"0": {"after": [], "afterTaskIds": [private["id"]]}},
    })
    assert response.status_code == 404
    assert _tool(managed_env, command, 'propose', {'operations':[{'kind':'update','taskId':private['id'],'fields':{'title':'Stolen'}}]}).status_code == 404
    overview = _tool(managed_env, command, 'overview').json()
    assert overview['total'] == 0

    def reject_full_read(*args, **kwargs):
        raise AssertionError("The manager reads only the requested page of Threads and messages")

    monkeypatch.setattr(managed_env[0].state.session_store, "get_session", reject_full_read)
    monkeypatch.setattr(managed_env[0].state.session_store, "list_session_snapshots", reject_full_read)
    assert _tool(managed_env, command, 'thread', {'threadId':'missing'}).status_code == 404
    thread = _tool(managed_env, command, 'thread', {'threadId':started['threadId']})
    assert thread.status_code == 200
    assert [message['text'] for message in thread.json()['messages'] if message['kind'] == 'user'] == [
        'What should we do next?',
    ]
    assert _tool(managed_env, command, 'threads').status_code == 200


def test_manager_pages_messages_and_caps_visible_run_output(managed_env, monkeypatch):
    app, _, _, project, *_ = managed_env
    _, command = _start(managed_env)
    store = app.state.session_store
    thread = store.create_session({
        "ownerUserId": project["ownerUserId"], "projectId": project["id"],
        "workspacePath": "/workspace", "taskGoal": "Original goal",
    })
    thread_id = thread["id"]
    timestamp = datetime.fromisoformat(thread["createdAt"])

    def append(event_type, body):
        nonlocal timestamp
        timestamp += timedelta(milliseconds=1)
        event = relay_event(event_type, thread_id, {**body, "timestamp": timestamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")})
        store.append_event(thread_id, event, hydrate_events=False)

    for index in range(51):
        append("user.message", {"text": f"Message {index}"})
    append("agent.started", {"runId": "finished", "agent": "codex"})
    append("agent.completed", {
        "runId": "finished", "agent": "codex", "agentLog": "Published report",
        "status": "completed", "exitCode": 0,
    })
    append("agent.started", {"runId": "unfinished", "agent": "codex"})
    append("agent.output.batch", {"runId": "unfinished", "agent": "codex", "entries": [
        {"stream": "stdout", "text": "é" * 7950},
        {"stream": "stdout", "text": "a" * 60},
    ]})

    consumed = []
    load_output = store._message_output

    def record_output(conn, thread, run_ids, limit):
        consumed.append(set(run_ids))
        return load_output(conn, thread, run_ids, limit)

    monkeypatch.setattr(store, "_message_output", record_output)
    first = _tool(managed_env, command, "thread", {"threadId": thread_id, "cursor": 0}).raise_for_status().json()
    last = _tool(managed_env, command, "thread", {"threadId": thread_id}).raise_for_status().json()
    assert first["messages"][0]["text"] == "Original goal"
    assert first["nextCursor"] == 50
    assert last["coverage"] == {"total": 54, "shown": 50, "maxMessageChars": 8000}
    reports = {message.get("runId"): message for message in last["messages"]}
    finished, unfinished = reports["finished"], reports["unfinished"]
    assert finished["text"] == "Published report" and finished["truncated"] is False
    assert unfinished["text"] == "é" * 7950 + "a" * 50 and unfinished["truncated"] is True
    assert consumed == [set(), {"unfinished"}]


def test_cycle_apply_rolls_back_metadata_and_rejects_dismissed_proposal(managed_env, monkeypatch):
    app, client, _, project, *_ = managed_env
    _, command = _start(managed_env)
    first = client.post('/api/v1/tasks',json={'title':'First','projectId':project['id']}).json()
    second = client.post('/api/v1/tasks',json={'title':'Second','projectId':project['id']}).json()
    client.put(f"/api/v1/tasks/{second['id']}/prerequisites",json={'prerequisiteTaskIds':[first['id']]})
    staged = _tool(managed_env,command,'propose',{'operations':[
        {'kind':'update','taskId':first['id'],'fields':{'title':'Must roll back'}},
        {'kind':'prerequisites','taskId':first['id'],'afterTaskIds':[second['id']]},
    ]}).json()['proposal']
    url=f"/api/v1/projects/{project['id']}/manager/proposals/{staged['id']}"
    manager_transaction = app.state.project_store.manager_transaction

    def lock_project(*args, **kwargs):
        assert app.state.registry.dispatch_lock._held_here()
        return manager_transaction(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(app.state.project_store, 'manager_transaction', lock_project)
        applied = client.post(f'{url}/apply', json={'idempotencyKey': 'cycle'})
    assert applied.status_code == 409, applied.text
    assert client.get(f"/api/v1/tasks/{first['id']}").json()['title'] == 'First'
    edited = client.post(f'{url}/apply', json={
        'idempotencyKey': 'edited-cycle', 'operationIds': ['0'],
        'dependencies': {'0': {'after': [], 'afterTaskIds': [second['id']]}},
    })
    assert edited.status_code == 409 and 'cycle' in edited.text
    assert client.get(f"/api/v1/tasks/{first['id']}").json()['title'] == 'First'
    assert client.post(f'{url}/dismiss').status_code == 200
    assert client.post(f'{url}/apply',json={'idempotencyKey':'dismissed'}).status_code == 409


def test_concurrent_manager_discussions_each_create_a_thread(managed_env):
    from concurrent.futures import ThreadPoolExecutor

    app, client, _, project, *_ = managed_env
    url = f"/api/v1/projects/{project['id']}/manager/conversation"
    with ThreadPoolExecutor(max_workers=4) as pool:
        responses = list(pool.map(lambda _: client.post(url), range(4)))
    assert all(response.status_code == 200 for response in responses)
    assert len({response.json()["threadId"] for response in responses}) == 4
    assert len(app.state.session_store.list_sessions()) == 4


def test_concurrent_manager_proposal_applications_are_serialized(managed_env):
    from concurrent.futures import ThreadPoolExecutor

    _, client, _, project, *_ = managed_env
    _, command = _start(managed_env)
    staged = _tool(managed_env,command,'propose',{'operations':[{'kind':'create','fields':{'title':'Exactly once'}}]}).json()['proposal']
    url=f"/api/v1/projects/{project['id']}/manager/proposals/{staged['id']}/apply"
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: client.post(url,json={'idempotencyKey':'concurrent'}),range(2)))
    assert [r.status_code for r in responses] == [200,200]
    assert responses[0].json() == responses[1].json()
    assert len(client.get('/api/v1/tasks').json()['tasks']) == 1


def test_archived_history_remains_readable_and_new_work_is_refused(managed_env):
    app, client, node, project, *_ = managed_env
    started, command = _start(managed_env)
    _complete(app,node,command,started['threadId'])
    current=client.get(f"/api/v1/projects/{project['id']}").json()['project']
    archived=client.post(f"/api/v1/projects/{project['id']}/archive?expectedVersion={current['version']}")
    assert archived.status_code == 200
    url=f"/api/v1/projects/{project['id']}/manager"
    assert client.get(url).status_code == 200
    assert client.get(f'{url}/overview').status_code == 200
    assert client.post(f'{url}/conversation').status_code == 409
    assert client.get(f"/api/v1/threads/{started['threadId']}").status_code == 200
    assert _say(client, started['threadId'], 'More work', project['managerAgentId'], 'archived').status_code in (404, 409)


def test_legacy_manager_and_lead_do_not_grant_bot_access(setup_env):
    app, client, _, project, planner, builder = setup_env
    legacy = app.state.project_store.create_project(project['ownerUserId'], {
        'name': 'Legacy project', 'computerId': project['computerId'], 'leadAgentId': builder['id'],
        'members': [
            {'agentId': planner['id'], 'role': 'project_manager', 'responsibilities': 'Coordinate', 'enabled': True},
            {'agentId': builder['id'], 'role': 'implementer', 'responsibilities': 'Build', 'enabled': True},
        ],
    })
    read = client.get(f"/api/v1/projects/{legacy['id']}").json()['project']
    assert read['managerAgentId'] is read['botAgentId'] is None
    assert 'leadAgentId' not in read
    assert read['members'][0]['role'] == 'planner'
    assert 'projectManager' not in read['members'][0]
    assert 'projectManager' not in read['members'][1]
    assert 'managerInitialized' not in read
    unassigned = app.state.project_store.create_project(project['ownerUserId'], {
        'name': 'Never assigned', 'computerId': project['computerId'], 'leadAgentId': None, 'members': [],
    })
    assert client.get(f"/api/v1/projects/{unassigned['id']}/manager").json()['manager']['agentId'] is None
    assert app.state.project_store.get_project(unassigned['id'])['version'] == unassigned['version']
    assert not app.state.session_store.list_sessions()


def test_crewed_project_manager_does_not_dispatch_the_roster(setup_env):
    from test_project_plan_api import _crewed
    app,client,node,project,planner,builder=setup_env
    crewed=_crewed(client,project,planner,builder)
    assert crewed['managerAgentId'] == planner['id']
    view=client.get(f"/api/v1/projects/{project['id']}/manager").json()
    response=client.put(f"/api/v1/projects/{project['id']}/manager",json={'agentId':builder['id'],'expectedVersion':view['project']['version']})
    assert response.status_code == 200
    assert response.json()['project']['botAgentId'] == builder['id']
    assert [m['role'] for m in response.json()['project']['members']] == ['planner','implementer']
    _,command=_start(setup_env)
    assert command['logicalAgentId'] == builder['id']
    assert command['state']['project_manager']['agentId'] == builder['id']
    assert len(app.state.session_store.list_sessions()) == 1


def test_project_creation_accepts_manager_choice_without_executing(setup_env):
    app,client,node,_,_,builder=setup_env
    result=client.post('/api/v1/projects',json={'name':'Explicit manager','daemonNodeId':node['id'],'members':[],'managerAgentId':builder['id']})
    assert result.status_code == 201, result.text
    assert result.json()['project']['managerAgentId'] == builder['id']
    invalid=client.post('/api/v1/projects',json={'name':'Invalid manager','daemonNodeId':node['id'],'members':[],'managerAgentId':'missing'})
    assert invalid.status_code == 400
    empty=client.post('/api/v1/projects',json={'name':'No crew','daemonNodeId':node['id'],'members':[]})
    assert empty.json()['project']['managerAgentId'] is None
    crew=[{'agentId':builder['id'],'role':'reviewer','responsibilities':'Review','enabled':True}]
    led=client.post('/api/v1/projects',json={'name':'Led','daemonNodeId':node['id'],'members':crew,'leadAgentId':builder['id']}).json()['project']
    assert led['managerAgentId'] is None
    assert led['members'][0]['role'] == builder['defaultRole']
    open_role=client.post('/api/v1/projects',json={'name':'Open role','daemonNodeId':node['id'],'members':crew,'leadAgentId':builder['id'],'managerAgentId':None}).json()['project']
    assert open_role['managerAgentId'] is None
    assert not app.state.session_store.list_sessions()


def test_project_updates_include_agent_reports_from_project_conversations(managed_env):
    app,client,node,project,planner,*_=managed_env
    started,first=_start(managed_env)
    _complete(app,node,first,started['threadId'])
    response=_say(client,started['threadId'],'What changed?',planner['id'],'updates-after-report')
    assert response.status_code == 202,response.text
    command=_take_command(app,node)
    activity=_tool(managed_env,command,'activity').json()
    assert any(item['event'].get('type') == 'agent.completed' and 'Drafted the setup.' in item['event'].get('agentLog','') for item in activity['events'])


def test_project_bot_preserves_global_agent_roles(setup_env):
    app,client,node,project,planner,builder=setup_env
    current=client.get(f"/api/v1/projects/{project['id']}").json()['project']
    response=client.patch(f"/api/v1/projects/{project['id']}",json={
        'expectedVersion':current['version'],'botAgentId':builder['id'],
        'members':[
            {'agentId':planner['id'],'role':'project_manager','responsibilities':'Manage this project','enabled':True},
            {'agentId':builder['id'],'role':'implementer','responsibilities':'Build','enabled':True},
        ],
    })
    assert response.status_code == 200,response.text
    saved=response.json()['project']
    assert saved['managerAgentId'] == builder['id']
    assert saved['members'][0]['role'] == 'planner'
    assert 'projectManager' not in saved['members'][0]
    assert saved['members'][1]['projectManager'] is True
    assert saved['botAgentId'] == builder['id']
    assert app.state.agent_store.get_agent(planner['id'])['defaultRole'] == 'planner'
    reviewer=client.patch(f"/api/v1/projects/{project['id']}",json={
        'expectedVersion':saved['version'],'leadAgentId':builder['id'],'members':[
            {'agentId':planner['id'],'role':'reviewer','projectManager':True,'responsibilities':'Review and manage','enabled':True},
            {'agentId':builder['id'],'role':'implementer','responsibilities':'Build','enabled':True},
        ],
    })
    assert reviewer.status_code == 200,reviewer.text
    assert reviewer.json()['project']['members'][0]['role'] == 'planner'
    assert reviewer.json()['project']['managerAgentId'] == builder['id']
    duplicate=client.patch(f"/api/v1/projects/{project['id']}",json={
        'expectedVersion':reviewer.json()['project']['version'],'leadAgentId':builder['id'],
        'members':[{**m,'projectManager':True} for m in reviewer.json()['project']['members']],
    })
    assert duplicate.status_code == 400


def test_open_manager_uses_a_normal_agent_thread_without_dispatch(managed_env):
    app,client,node,project,planner,_=managed_env
    response=client.post(f"/api/v1/projects/{project['id']}/manager/conversation")
    assert response.status_code == 200,response.text
    thread_id=response.json()['threadId']
    session=client.get(f'/api/v1/threads/{thread_id}').json()
    assert session.get('ownerAgentId') is None
    assert session['participantAgentIds'] == [planner['id']]
    assert not session['agentRuns']
    _ready(app,node)
    message=client.post(f'/api/v1/threads/{thread_id}/messages',json={
        'text':'What changed in the project?','intent':'accomplish','idempotencyKey':'normal-manager-message',
    })
    assert message.status_code == 202,message.text
    command=_take_command(app,node)
    assert command['logicalAgentId'] == planner['id']
    assert command['state']['project_manager']['projectId'] == project['id']


@pytest.mark.parametrize("via_roster", [False, True])
def test_handover_keeps_the_thread_and_roles_and_the_former_manager_stays_normal(managed_env, via_roster):
    app, client, node, project, first, second = managed_env
    thread_id = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()['threadId']
    project = client.get(f"/api/v1/projects/{project['id']}").json()['project']
    first_role = next(m for m in project['members'] if m['agentId'] == first['id'])['role']
    changed = client.patch(f"/api/v1/projects/{project['id']}",json={
        'expectedVersion':project['version'],'botAgentId':second['id'],'members':[
            {k:v for k,v in m.items() if k != 'projectManager'} for m in project['members']
        ]+[{'agentId':second['id'],'role':'implementer','responsibilities':'Coordinate','enabled':True}],
    }) if via_roster else client.put(f"/api/v1/projects/{project['id']}/manager", json={
        'agentId':second['id'], 'expectedVersion':project['version'],
    })
    assert changed.status_code == 200, changed.text
    saved = changed.json()['project']
    assert saved['managerAgentId'] == second['id']
    assert next(m for m in saved['members'] if m['agentId'] == first['id'])['role'] == first_role
    thread = client.get(f'/api/v1/threads/{thread_id}').json()
    assert thread.get('ownerAgentId') is None
    assert thread['participantAgentIds'] == [first['id']]
    assert not any(e['type'] == 'thread.project_manager_assigned' for e in thread['events'])
    _ready(app,node)
    former = _say(client, thread_id, 'Update?', first['id'], 'former-manager')
    assert former.status_code == 202, former.text
    command = _take_command(app,node)
    assert command['logicalAgentId'] == first['id']
    assert 'project_manager' not in command['state']
    response = client.post(f"/api/v1/projects/{project['id']}/manager/conversation")
    assert response.status_code == 200, response.text
    assert response.json()['threadId'] != thread_id
    assert response.json()['agentId'] == second['id']
    new_thread = client.get(f"/api/v1/threads/{response.json()['threadId']}").json()
    assert new_thread['participantAgentIds'] == [second['id']]


def test_manager_role_grants_run_context_outside_canonical_thread(managed_env):
    app,client,node,project,manager,*_ = managed_env
    _ready(app,node)
    thread = app.state.session_store.create_session({
        'ownerUserId':project['ownerUserId'],'ownerAgentId':manager['id'],
        'projectId':project['id'],'computerId':project['computerId'],
        'workspaceLayout':'project','workspacePath':'','workspaceSubpath':project['workspaceSubpath'],
        'participants':['human'],'taskGoal':'Another project conversation',
    })
    response = client.post(f"/api/v1/threads/{thread['id']}/messages", json={
        'text':'Explain this project', 'addressAgentIds':[manager['id']], 'idempotencyKey':'role-scope',
    })
    assert response.status_code == 202,response.text
    command = _take_command(app,node)
    assert command['state']['project_manager']['agentId'] == manager['id']
    assert command['state']['project_manager']['projectId'] == project['id']
    read = _tool(managed_env,command,'overview')
    assert read.status_code == 200,read.text
    external = TestClient(app)
    grant = external.post(f"/api/v1/daemon-nodes/{node['id']}/mcp-token",headers={
        'Authorization':f"Bearer token_{node['id']}",
    },json={'commandId':command['id'],'leaseId':command['leaseId']})
    assert grant.status_code == 201,grant.text
    staged = external.post(f"/api/v1/mcp/projects/{project['id']}/tools",headers={
        'Authorization':f"Bearer {grant.json()['token']}",
    },json={'tool':'propose','arguments':{'operations':[{'kind':'create','fields':{'title':'Ordinary Thread proposal'}}]}})
    assert staged.status_code == 200,staged.text
    assert staged.json()['proposal']['threadId'] == thread['id']
    assert staged.json()['proposal']['runId'] == command['runId']
    assert app.state.project_store.get_project(project['id'])['managerThreadId'] is None


def test_an_older_computer_runs_the_manager_without_its_tools(managed_env):
    app, client, node, project, planner, _ = managed_env
    _ready(app, node, tools=False)
    thread_id = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()['threadId']
    view = client.get(f"/api/v1/projects/{project['id']}/manager").json()
    assert view['manager']['reason'] == 'project_manager_update_required'
    assert _say(client, thread_id, 'Status?', planner['id'], 'old-computer').status_code == 202
    command = _take_command(app, node)
    assert command['logicalAgentId'] == planner['id']
    assert 'project_manager' not in command['state']


def test_manager_keeps_its_tools_after_another_agent_in_the_same_thread(managed_env):
    app, client, node, project, planner, builder = managed_env
    _ready(app, node)
    thread_id = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    response = client.post(f"/api/v1/threads/{thread_id}/messages", json={
        "text": "Plan and build", "intent": "accomplish",
        "addressAgentIds": [builder["id"], planner["id"]], "idempotencyKey": "two-agents",
    })
    assert response.status_code == 400 and "project_bot_task_required" in response.text
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert _say(client, thread_id, "Explain the design", builder["id"], "builder").status_code == 202
    command = _take_command(app, node)
    assert command["logicalAgentId"] == builder["id"]
    assert "project_manager" not in command["state"]
    _complete(app, node, command, thread_id)
    assert _say(client, thread_id, "Plan the work", planner["id"], "manager").status_code == 202
    command = _take_command(app, node)
    assert command["logicalAgentId"] == planner["id"]
    assert command["state"]["project_manager"]["agentId"] == planner["id"]


def _run_task(env, body):
    app, client, node, project, *_ = env
    _ready(app, node)
    created = client.post("/api/v1/tasks", json={"projectId": project["id"], **body})
    assert created.status_code == 201, created.text
    started = client.post(f"/api/v1/tasks/{created.json()['id']}/runs", json={})
    assert started.status_code == 202, started.text
    assert started.json()["dispatch"]["state"] == "started", started.json()
    return _take_command(app, node)


@pytest.mark.parametrize("routine", [False, True])
def test_project_bot_discusses_but_cannot_take_work(managed_env, routine):
    from automation_helpers import WEEKLY_TRIGGERS

    app, client, node, project, planner, _ = managed_env
    assert project["botAgentId"] == planner["id"]
    fields = {"isRoutine": True, "routineState": "active", "routineTriggers": WEEKLY_TRIGGERS} if routine else {}
    response = client.post("/api/v1/tasks", json={
        "projectId": project["id"], "title": "Weekly digest", "assignedAgentId": planner["id"], **fields,
    })
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "project_bot_cannot_take_tasks"
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []
    _, command = _start(managed_env)
    assert command["logicalAgentId"] == planner["id"]
    assert command["state"]["project_manager"]["isBot"] is True
    assert _tool(managed_env, command, "overview").status_code == 200


def test_non_member_cannot_receive_a_project_task(managed_env):
    app, client, node, project, _, builder = managed_env
    response = client.post("/api/v1/tasks", json={
        "projectId": project["id"], "title": "Build the page", "assignedAgentId": builder["id"],
    })
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "project_agent_not_member"
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


def _join(env, agent, role="implementer"):
    _, client, _, project, *_ = env
    current = client.get(f"/api/v1/projects/{project['id']}").json()["project"]
    members = [*current["members"], {"agentId": agent["id"], "role": role, "responsibilities": "Build"}]
    response = client.patch(f"/api/v1/projects/{project['id']}",
                            json={"expectedVersion": current["version"], "members": members})
    assert response.status_code == 200, response.text


def test_a_roster_member_reads_project_tasks_but_cannot_propose(managed_env):
    _, _, _, project, _, builder = managed_env
    _join(managed_env, builder)
    command = _run_task(managed_env, {"title": "Build the page", "assignedAgentId": builder["id"]})
    assert command["logicalAgentId"] == builder["id"]
    assert "project_manager" not in command["state"]
    assert command["state"]["project_reader"] == {
        **command["state"]["project_reader"], "projectId": project["id"], "agentId": builder["id"],
    }
    assert _tool(managed_env, command, "overview").status_code == 200
    assert _tool(managed_env, command, "tasks").status_code == 200
    refused = _tool(managed_env, command, "propose", {"operations": [{"kind": "create", "fields": {"title": "Sneak"}}]})
    assert refused.status_code == 403
    assert refused.json()["detail"] == "project_manager_required"


def test_an_older_computer_runs_a_roster_member_without_read_tools(managed_env):
    app, client, node, project, _, builder = managed_env
    _join(managed_env, builder)
    _ready(app, node, reader=False)
    created = client.post("/api/v1/tasks", json={"projectId": project["id"], "title": "Build", "assignedAgentId": builder["id"]})
    assert client.post(f"/api/v1/tasks/{created.json()['id']}/runs", json={}).status_code == 202
    command = _take_command(app, node)
    assert command["logicalAgentId"] == builder["id"]
    assert "project_reader" not in command["state"]


def test_a_setup_draft_by_the_manager_keeps_its_own_workflow(managed_env):
    app, client, node, project, planner, _ = managed_env
    _ready(app, node, setup=True)
    started = client.post(f"/api/v1/projects/{project['id']}/setup", json={
        "intent": "Plan the launch", "agentId": planner["id"],
    })
    assert started.status_code == 202, started.text
    command = _take_command(app, node)
    assert command["logicalAgentId"] == planner["id"]
    assert "project_manager" not in command["state"]
    assert "project_reader" not in command["state"]


def test_changing_the_linked_bot_transfers_management_tools(managed_env):
    _, client, _, project, former, successor = managed_env
    assert client.patch(f"/api/v1/agents/{successor['id']}", json={"defaultRole": "reviewer"}).status_code == 200
    _join(managed_env, successor)
    current = client.get(f"/api/v1/projects/{project['id']}").json()["project"]
    response = client.patch(f"/api/v1/projects/{project['id']}", json={
        "expectedVersion": current["version"], "botAgentId": successor["id"],
    })
    assert response.status_code == 200, response.text
    saved = response.json()["project"]
    assert saved["managerAgentId"] == successor["id"]
    assert next(m for m in saved["members"] if m["agentId"] == successor["id"])["role"] == "reviewer"
    assert not next(m for m in saved["members"] if m["agentId"] == former["id"]).get("projectManager")
    assert saved["botAgentId"] == successor["id"]
    _, command = _start(managed_env)
    assert command["state"]["project_manager"]["agentId"] == successor["id"]
    staged = _tool(managed_env, command, "propose", {
        "operations": [{"kind": "create", "fields": {"title": "Proposed by lead"}}],
    })
    assert staged.status_code == 200, staged.text
    assert staged.json()["proposal"]["state"] == "pending"


def test_thread_proposal_reads_skip_the_manager_roster(managed_env, monkeypatch):
    app, client, _, project, *_ = managed_env
    result, command = _start(managed_env)
    staged = _tool(managed_env, command, "propose", {
        "operations": [{"kind": "create", "fields": {"title": "Generated task"}}],
    })
    assert staged.status_code == 200, staged.text
    url = f"/api/v1/projects/{project['id']}/manager/proposals"

    def unexpected_roster(*_args, **_kwargs):
        raise AssertionError("A thread proposal read must not recalculate the roster")

    monkeypatch.setattr(app.state.registry, "monitor_nodes", unexpected_roster)
    monkeypatch.setattr(app.state.session_store, "get_session_header", unexpected_roster)
    response = client.get(url, params={"threadId": result["threadId"]})
    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()["proposals"]] == [staged.json()["proposal"]["id"]]
    assert client.get(url, params={"threadId": project["id"]}).status_code == 404
    client.cookies.clear()
    assert client.get(url, params={"threadId": result["threadId"]}).status_code == 401


def test_message_browser_response_only_returns_a_bounded_transcript(managed_env):
    app, client, node, project, planner, _ = managed_env
    _ready(app, node)
    thread_id = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    path = f"/api/v1/threads/{thread_id}"
    from relay.persistence.events import relay_event

    for index in range(20):
        app.state.session_store.append_event(
            thread_id,
            relay_event("agent.output", thread_id, {
                "runId": "prior", "agent": "codex", "stream": "stdout", "sequence": index, "text": "x" * 16_000,
            }),
            hydrate_events=False,
        )
    response = client.post(f"{path}/messages?view=compact", json={
        "text": "Continue", "intent": "accomplish", "addressAgentIds": [planner["id"]],
        "idempotencyKey": "compact-turn",
    })
    assert response.status_code == 202, response.text
    body = response.json()
    assert 0 < body["eventStart"] < body["eventCount"]
    assert body["eventStart"] + len(body["events"]) == body["eventCount"]
    assert len(response.content) < 150_000
    assert body["execution"]


def test_named_bot_follows_reassignment_without_renaming_agents(managed_env):
    app, client, node, project, first, second = managed_env
    _ready(app, node)
    url = f"/api/v1/projects/{project['id']}/manager"
    data = {"expectedVersion": project["version"], "agentId": first["id"]}
    for invalid in ("@bad", "bad\nname", "a" * 65, second["displayName"]):
        assert client.put(url, json={**data, "botName": invalid}).status_code == 400
    saved = client.put(url, json={**data, "botName": "  Atlas  "}).json()["project"]
    assert saved["botName"] == "Atlas"
    assert "leadAgentId" not in saved
    thread = client.post(f"{url}/conversation").json()["threadId"]
    assert client.get(f"/api/v1/threads/{thread}").json()["title"].endswith(" · Atlas")
    changed = _assign(client, project, second)
    assert changed["botName"] == "Atlas"
    assert app.state.agent_store.get_agent(first["id"])["displayName"] == first["displayName"]
    response = _say(client, thread, "@Atlas Check progress", first["id"], "atlas-after-switch")
    assert response.status_code == 202, response.text
    command = _take_command(app, node)
    assert command["logicalAgentId"] == second["id"]
    _complete(app, node, command, thread)
    cleared = client.put(url, json={"agentId": None, "expectedVersion": changed["version"]}).json()["project"]
    assert cleared["botAgentId"] is None and cleared["botName"] == "Atlas"
    assert _say(client, thread, "@Atlas Check progress", first["id"], "atlas-cleared").status_code == 409


def test_queued_bot_mention_uses_current_assignment(managed_env):
    import asyncio
    from relay.collaboration.thread_queue.dispatcher import ThreadQueueDispatcher

    app, client, node, project, first, second = managed_env
    url = f"/api/v1/projects/{project['id']}/manager"
    saved = client.put(url, json={
        "expectedVersion": project["version"], "agentId": first["id"], "botName": "Atlas",
    }).json()["project"]
    discussion, active = _start(managed_env)
    thread_id = discussion["threadId"]
    queued = client.post(f"/api/v1/threads/{thread_id}/queue", json={
        "action": "enqueue", "id": "q_switch", "text": "@Atlas Status?", "addressAgentIds": [first["id"]],
    })
    assert queued.status_code == 200, queued.text
    _assign(client, saved, second)
    _complete(app, node, active, thread_id)
    asyncio.run(ThreadQueueDispatcher(app.state.context).dispatch(thread_id))
    assert _take_command(app, node)["logicalAgentId"] == second["id"]


def test_private_bot_is_project_only_editable_and_deletable(setup_env, monkeypatch):
    app, client, node, project, planner, _ = setup_env
    _ready(app, node)
    url = f"/api/v1/projects/{project['id']}/manager"
    profile = {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}
    response = client.put(url, json={"expectedVersion": project["version"], "agent": profile})
    assert response.status_code == 200, response.text
    saved = response.json()["project"]
    bot = saved["botAgentId"]
    assert bot and app.state.agent_store.get_agent(bot) is None
    assert saved["botAgent"]["availability"] == "ready"
    assert saved["botAgent"]["profileImageUrl"] == "/avatars/project-bots/robot-01.svg"
    directory = client.get("/api/v1/projects?view=directory").json()["projects"]
    assert directory[0]["botAgent"]["id"] == bot
    with monkeypatch.context() as offline:
        offline.setattr(app.state.registry, "monitor_nodes", lambda: [])
        detail = client.get(f"/api/v1/projects/{project['id']}").json()["project"]
        assert detail["botAgent"]["availability"] == "offline"
    other = client.post("/api/v1/projects", json={
        "name": "Other", "daemonNodeId": node["id"], "members": [],
    }).json()["project"]
    assert bot not in str(other)
    denied = client.patch(f"/api/v1/projects/{other['id']}", json={
        "expectedVersion": other["version"], "members": [{"agentId": bot, "enabled": True}],
    })
    assert denied.status_code == 400 and denied.json()["detail"] == "project_member_not_found"
    assert client.get(f"/api/v1/agents/{bot}").status_code == 404
    assert bot not in client.get("/api/v1/agents").text
    assert client.put(url, json={"expectedVersion": saved["version"], "agentId": planner["id"]}).status_code == 409
    assert client.patch(url.removesuffix("/manager"), json={
        "expectedVersion": saved["version"], "botAgentId": planner["id"],
    }).status_code == 400
    for invalid in ["/avatars/project-bots/robot-07.svg", "https://example.org/robot.svg"]:
        assert client.put(url, json={
            "expectedVersion": saved["version"], "agent": {**profile, "profileImageUrl": invalid},
        }).status_code == 400
    edited = client.put(url, json={
        "expectedVersion": saved["version"],
        "agent": {**profile, "roleLevel": "senior", "profileImageUrl": "/avatars/project-bots/robot-04.svg"},
    }).json()["project"]
    assert edited["botAgent"]["profileImageUrl"] == "/avatars/project-bots/robot-04.svg"
    assert edited["botAgentId"] == bot and edited["botAgent"]["version"] == 2
    thread = client.post(f"{url}/conversation").json()["threadId"]
    assert thread not in client.get("/api/v1/threads").text
    assert thread in client.get(f"/api/v1/threads?projectId={project['id']}").text
    response = _say(client, thread, "@Atlas Check progress", bot, "private")
    assert response.status_code == 202, response.text
    command = _take_command(app, node)
    assert command["logicalAgentId"] == bot
    assert command["state"]["project_manager"]["projectId"] == project["id"]
    _complete(app, node, command, thread)
    deleted = client.put(url, json={"expectedVersion": edited["version"], "agent": None}).json()["project"]
    assert not deleted["botAgentId"] and not deleted["botAgent"] and not deleted["members"]
    assert client.get(f"/api/v1/threads/{thread}").status_code == 200


def test_goal_proposal_edits_are_atomic_and_retryable(managed_env):
    app, client, node, project, bot, builder = managed_env
    _join(managed_env, builder)
    result, command = _start(managed_env, "Break login into tasks")
    self_assignment = {"title": "Login", "assignedAgentId": bot["id"]}
    denied = _tool(managed_env, command, "propose", {"operations": [
        {"kind": "create", "fields": self_assignment},
    ]})
    assert denied.status_code == 400 and "project_bot_cannot_take_tasks" in denied.text
    proposal = _tool(managed_env, command, "propose", {"operations": [
        {"kind": "create", "key": "design", "fields": {"title": "Design"}},
        {"kind": "create", "key": "build", "fields": {"title": "Build"}},
        {"kind": "create", "key": "test", "fields": {"title": "Test"}, "after": ["design"]},
    ]}).json()["proposal"]
    url = f"/api/v1/projects/{project['id']}/manager/proposals/{proposal['id']}/apply"
    _complete(app, node, command, result["threadId"])
    assert not client.get("/api/v1/tasks").json()["tasks"]
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []
    for changes, status in [
        ({"fields": {"1": self_assignment}}, 400),
        ({"operationIds": ["1", "2"]}, 400),
        ({"dependencies": {"0": {"after": ["test"], "afterTaskIds": []}}}, 400),
        ({"dependencies": {"1": {"after": ["build"], "afterTaskIds": []}}}, 400),
        ({"dependencies": {"1": {"after": [], "afterTaskIds": ["foreign"]}}}, 404),
        ({"dependencies": {"1": {"after": ["design"] * 11, "afterTaskIds": []}}}, 400),
        ({"dependencies": {"3": {}}}, 400),
    ]:
        response = client.post(url, json={"idempotencyKey": "retry", **changes})
        assert response.status_code == status, response.text
        assert not client.get("/api/v1/tasks").json()["tasks"]
    fields = {"title": "Implement login", "description": "Acceptance: reject bad passwords",
              "assignedAgentId": builder["id"]}
    body = {"idempotencyKey": "retry", "fields": {"1": fields},
            "dependencies": {"1": {"after": ["design"], "afterTaskIds": []},
                             "2": {"after": ["build"], "afterTaskIds": []}}}
    applied = client.post(url, json=body)
    assert applied.status_code == 200, applied.text
    assert client.post(url, json=body).json() == applied.json()
    assert client.post(url, json={**body, "dependencies": {}}).status_code == 409
    assert len(client.get("/api/v1/tasks").json()["tasks"]) == 3
    design, build, test = [client.get(f"/api/v1/tasks/{t['id']}").json() for t in applied.json()["tasks"]]
    assert all(t["status"] == "backlog" for t in (design, build, test))
    assert not design.get("assignedAgentId")
    assert all(build[k] == v for k, v in fields.items())
    assert build["prerequisiteTaskIds"] == [design["id"]]
    assert test["prerequisiteTaskIds"] == [build["id"]]
    assert applied.json()["proposal"]["operations"][2]["after"] == ["build"]


def test_unaddressed_follow_up_reaches_current_private_bot(setup_env):
    app, client, node, project, *_ = setup_env
    _ready(app, node)
    url = f"/api/v1/projects/{project['id']}/manager"
    profile = {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}
    first = client.put(url, json={"expectedVersion": project["version"], "agent": profile}).json()["project"]
    thread = client.post(f"{url}/conversation").json()["threadId"]

    def send(text, bot_id):
        response = client.post(f"/api/v1/threads/{thread}/messages", json={
            "text": text, "intent": "accomplish", "idempotencyKey": text,
        })
        assert response.status_code == 202, response.text
        command = _take_command(app, node)
        assert command["logicalAgentId"] == bot_id
        assert command["state"]["project_manager"]["projectId"] == project["id"]
        _complete(app, node, command, thread)

    send("Status", first["botAgentId"])
    removed = client.put(url, json={"expectedVersion": first["version"], "agent": None}).json()["project"]
    current = client.put(url, json={"expectedVersion": removed["version"], "agent": profile}).json()["project"]
    assert current["botAgentId"] != first["botAgentId"]
    send("Continue", current["botAgentId"])
