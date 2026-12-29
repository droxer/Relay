"""A reviewed plan preserves the chosen Project Workflow without launching work."""
import pytest

import test_project_manager_api as manager
from test_project_manager_api import _complete, _join, _start, _tool

setup_env = manager.setup_env
managed_env = manager.managed_env


@pytest.fixture
def plan(managed_env):
    app, client, node, project, _, builder = managed_env
    _join(managed_env, builder)
    response = client.post("/api/v1/workflows", json={
        "projectId": project["id"], "name": "Login delivery", "workflowSteps": [{
            "id": "build", "name": "Build", "agentId": builder["id"],
            "instructions": "Implement login", "requiresApproval": True,
            "acceptanceCriteria": ["Verify the callback"],
        }],
    })
    assert response.status_code == 201, response.text
    workflow = response.json()["workflow"]
    thread, command = _start(managed_env, "Plan GitHub login")
    operations = [
        {"kind": "create", "key": "rules", "fields": {"title": "Callback rules", "assignedAgentId": builder["id"]}},
        {"kind": "create", "after": ["rules"], "fields": {"title": "Implement login",
         "assignedWorkflowId": workflow["id"], "description": "Verify the callback"}},
    ]
    return workflow, thread, command, operations


def stage(env, plan):
    workflow, thread, command, operations = plan
    app, client, node, project, *_ = env
    response = _tool(env, command, "propose", {"operations": operations})
    assert response.status_code == 200, response.text
    proposal = response.json()["proposal"]
    assert proposal["operations"][1]["workflowVersion"] == workflow["version"]
    _complete(app, node, command, thread["threadId"])
    url = f"/api/v1/projects/{project['id']}/manager/proposals/{proposal['id']}/apply"
    return url, {"idempotencyKey": "apply", "workflowReviews": {
        "1": {"id": workflow["id"], "version": workflow["version"]},
    }}


def test_apply_mixed_plan_once_in_backlog(managed_env, plan):
    app, client, node, project, _, builder = managed_env
    workflow, _, command, _ = plan
    url, body = stage(managed_env, plan)
    assert client.post(url, json={"idempotencyKey": "old-client"}).status_code == 409
    extra_review = {"0": body["workflowReviews"]["1"], **body["workflowReviews"]}
    assert client.post(url, json={**body, "workflowReviews": extra_review}).status_code == 400
    assert client.post(url, json={**body, "operationIds": ["1"]}).status_code == 400
    assert not client.get("/api/v1/tasks").json()["tasks"]
    result = client.post(url, json=body)
    assert result.status_code == 200, result.text
    assert client.post(url, json=body).json() == result.json()
    rules, login = result.json()["tasks"]
    assert [op["atApplication"] for op in result.json()["proposal"]["operations"]] == ["ready", "waiting"]
    assert rules["assignedAgentId"] == builder["id"]
    assert login["assignedWorkflowId"] == workflow["id"]
    assert login["prerequisiteTaskIds"] == [rules["id"]]
    assert login["status"] == rules["status"] == "backlog"
    assert len(client.get("/api/v1/tasks").json()["tasks"]) == 2
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


def test_apply_validates_selection_and_preserves_proposal_order(managed_env, plan):
    _, client, *_ = managed_env
    url, body = stage(managed_env, plan)
    for changes, code in [
        ({"operationIds": ["0", "0"]}, "manager_selection_invalid"),
        ({"operationIds": ["missing"]}, "manager_selection_invalid"),
        ({"operationIds": ["0"]}, "manager_assignment_invalid"),
        ({"fields": {"missing": {}}}, "manager_fields_invalid"),
        ({"dependencies": {"missing": {}}}, "manager_prerequisites_invalid"),
    ]:
        response = client.post(url, json={**body, **changes})
        assert response.status_code == 400
        assert response.json()["detail"] == code

    response = client.post(url, json={**body, "operationIds": ["1", "0"]})
    assert response.status_code == 200, response.text
    applied = response.json()["proposal"]
    assert applied["appliedOperationIds"] == ["1", "0"]
    assert [op["id"] for op in applied["operations"]] == ["0", "1"]


def test_candidates_are_scoped_and_create_only(managed_env, plan):
    app, client, _, project, _, builder = managed_env
    workflow, _, command, operations = plan
    overview = _tool(managed_env, command, "overview").json()
    [candidate] = overview["workflows"]
    assert candidate["available"] and candidate["id"] == workflow["id"]
    [step] = candidate["workflowSteps"]
    assert step["requiresApproval"] and step["acceptanceCriteria"] == ["Verify the callback"]
    view = client.get(f"/api/v1/projects/{project['id']}/manager").json()
    assert view["proposalAgents"] == [{"id": builder["id"], "displayName": builder["displayName"]}]
    assert view["workflows"][0]["version"] == workflow["version"]
    fields = operations[1]["fields"]
    for kind, invalid in [
        ("update", fields), ("prerequisites", fields),
        ("create", {**fields, "assignedAgentId": builder["id"]}),
        ("create", {**fields, "assignedTeamId": "team"}),
        ("create", {**fields, "assignedWorkflowId": "preset:lead_led"}),
        ("create", {**fields, "assignedWorkflowId": []}),
    ]:
        response = _tool(managed_env, command, "propose", {"operations": [{"kind": kind, "fields": invalid}]})
        assert response.status_code in (400, 409), response.text
    from relay.projects.manager_reads import manager_overview
    assert "workflows" not in manager_overview(app.state.context, project, include_management_details=False)


@pytest.mark.parametrize("change", ["edit", "disable", "member"])
def test_live_assignment_checked_before_application(managed_env, plan, change):
    app, client, _, project, _, builder = managed_env
    workflow = plan[0]
    url, body = stage(managed_env, plan)
    if change == "member":
        body["fields"] = {"0": {"title": "Callback rules"}}
        store = app.state.project_store
        current = store.get_project(project["id"])
        members = [{**m, "enabled": False} if m["agentId"] == builder["id"] else m for m in current["members"]]
        store.update_project(project["id"], {"members": members}, expected_version=current["version"])
    else:
        patch = {"name": "Revised"} if change == "edit" else {"enabled": False}
        assert client.patch(f"/api/v1/workflows/{workflow['id']}", json=patch).status_code == 200
    response = client.post(url, json=body)
    assert response.status_code in (400, 409), response.text
    assert not client.get("/api/v1/tasks").json()["tasks"]
    if change == "edit":
        assert "manager_workflow_stale" in response.text
        body["workflowReviews"]["1"]["version"] += 1
        assert client.post(url, json=body).status_code == 200


def test_explicit_replacement_and_clear(managed_env, plan):
    _, client, _, _, _, builder = managed_env
    url, body = stage(managed_env, plan)
    fields = {"1": {"title": "Login", "assignedAgentId": builder["id"]}}
    assert client.post(url, json={**body, "fields": fields}).status_code == 409
    result = client.post(url, json={**body, "fields": fields, "workflowReviews": {"1": None}})
    assert result.status_code == 200, result.text
    assert result.json()["tasks"][1]["assignedAgentId"] == builder["id"]
    assert not result.json()["tasks"][1].get("assignedWorkflowId")


@pytest.mark.parametrize("candidate_count", [0, 2])
def test_ambiguous_plan_keeps_assignment_open_until_owner_review(managed_env, candidate_count):
    app, client, node, project, _, builder = managed_env
    _join(managed_env, builder)
    for name in ("Login", "Login with approval")[:candidate_count]:
        response = client.post("/api/v1/workflows", json={
            "projectId": project["id"], "name": name, "workflowSteps": [{
                "id": "build", "name": "Build", "agentId": builder["id"],
                "instructions": "Implement login", "requiresApproval": name.endswith("approval"),
            }],
        })
        assert response.status_code == 201, response.text
    thread, command = _start(managed_env, "Plan GitHub login")
    choices = _tool(managed_env, command, "overview").json()["workflows"]
    assert len(choices) == candidate_count
    operation = {"kind": "create", "fields": {"title": "Login"}, "rationale": "Confirm approval policy"}
    proposal = _tool(managed_env, command, "propose", {"operations": [operation]}).json()["proposal"]
    assert proposal["operations"][0]["fields"] == operation["fields"]
    _complete(app, node, command, thread["threadId"])
    url = f"/api/v1/projects/{project['id']}/manager/proposals/{proposal['id']}/apply"
    body = {"idempotencyKey": "pick"}
    if choices:
        choice = next(c for c in choices if c["workflowSteps"][0]["requiresApproval"])
        body["fields"] = {"0": {"title": "Login", "assignedWorkflowId": choice["id"]}}
        assert client.post(url, json=body).status_code == 409
        body["workflowReviews"] = {"0": {"id": choice["id"], "version": choice["version"]}}
    result = client.post(url, json=body)
    assert result.status_code == 200, result.text
    [task] = result.json()["tasks"]
    [applied] = result.json()["proposal"]["operations"]
    assert applied["atApplication"] == ("ready" if choices else "unassigned")
    assert task.get("assignedWorkflowId") == (choice["id"] if choices else None)
    assert task["status"] == "backlog"


def test_source_question_matches_round_start_even_with_a_later_message():
    from relay.projects.manager_proposals import _discussion_refs

    refs = _discussion_refs([
        {"type": "user.message", "id": "opening", "timestamp": "t1"},
        {"type": "collaboration.round.started", "manifest": {"roundId": "round"}},
        {"type": "user.message", "id": "follow-up", "timestamp": "t2"},
        {"type": "session.completed", "discussionEnd": {"roundId": "round", "reason": "natural"},
         "agentMessages": [{"id": "response"}]},
    ])
    assert refs == [{"roundId": "round", "messageId": "opening", "timestamp": "t1"}]


def test_owner_picks_earlier_discussion_and_only_its_references_are_persisted(managed_env):
    import json
    from test_project_bot_discussion import _ready
    from test_project_manager_api import _say, _take_command

    app, client, node, project, bot, builder = managed_env
    _join(managed_env, builder)
    _ready(app, node)
    base = f"/api/v1/projects/{project['id']}/manager"
    thread = client.post(base + "/conversation").json()["threadId"]
    path = f"/api/v1/threads/{thread}"
    rounds = []
    for question in ("Require approval?", "Skip approval?"):
        response = client.post(path + "/messages", json={
            "text": question, "intent": "discuss", "addressAgentIds": [builder["id"], bot["id"]],
        })
        assert response.status_code == 202, response.text
        for reply in ("Review requirements", "Evidence", "Yes"):
            command = _take_command(app, node)
            _complete(app, node, command, thread, agent_log=json.dumps({"type": "result", "result": reply}))
        rounds.append(client.get(path).json()["discussionEnd"]["roundId"])
    assert _say(client, thread, "Plan the first option", bot["id"], "plan-first").status_code == 202
    command = _take_command(app, node)
    staged = _tool(managed_env, command, "propose", {"operations": [
        {"kind": "create", "fields": {"title": "Implement login"}, "rationale": "Review login"},
    ]})
    assert staged.status_code == 200, staged.text
    _complete(app, node, command, thread)
    refs = staged.json()["proposal"]["discussionRefs"]
    assert app.state.session_store.discussion_topics(thread, {refs[1]["messageId"]}) == {
        refs[1]["messageId"]: "Require approval?",
    }
    [proposal] = client.get(base + "/proposals", params={"threadId": thread}).json()["proposals"]
    assert [ref["topic"] for ref in proposal["discussionRefs"]] == ["Skip approval?", "Require approval?"]
    url = base + f"/proposals/{proposal['id']}/apply"
    body = {"idempotencyKey": "apply-discussion", "discussionRoundId": "foreign"}
    assert client.post(url, json=body).status_code == 409
    body["discussionRoundId"] = rounds[0]
    result = client.post(url, json=body)
    assert result.status_code == 200, result.text
    [task] = result.json()["tasks"]
    assert task["sourceDiscussion"]["roundId"] == rounds[0]
    assert "topic" not in task["sourceDiscussion"]
    review_url = f"/api/v1/tasks/{task['id']}/review"
    assert client.get(review_url).json()["sourceDiscussion"]["topic"] == "Require approval?"
    assert client.get(path + f"/deliberations/{rounds[0]}/export").json()["topic"] == "Require approval?"
    assert client.delete(path).status_code in (200, 202, 204)
    assert "sourceDiscussion" not in client.get(review_url).json()


def test_mcp_cannot_discover_or_propose_a_different_projects_workflow(managed_env, plan):
    from fastapi.testclient import TestClient
    from test_relay_mcp_work import call, credential
    from test_relay_mcp_protocol import _rpc

    app, owner, node, project, _, builder = managed_env
    workflow, _, command, operations = plan
    other = owner.post("/api/v1/projects", json={
        "name": "Elsewhere", "daemonNodeId": node["id"],
        "members": [{"agentId": builder["id"], "role": "implementer", "responsibilities": "Build"}],
    })
    assert other.status_code == 201, other.text
    foreign = owner.post("/api/v1/workflows", json={
        "projectId": other.json()["project"]["id"], "name": "Elsewhere", "workflowSteps": workflow["workflowSteps"],
    })
    assert foreign.status_code == 201, foreign.text
    token = credential(app, node, command)
    with TestClient(app) as client:
        overview = call(client, token, "relay_project_overview", projectId=project["id"])
        assert [item["id"] for item in overview["workflows"]] == [workflow["id"]]
        response = _rpc(client, token, "tools/call", {"name": "relay_propose_task_changes", "arguments": {
            "projectId": project["id"], "operations": [{"kind": "create", "fields": {
                "title": "Foreign", "assignedWorkflowId": foreign.json()["workflow"]["id"],
            }}],
        }})
        assert response.json()["result"]["isError"]
        operations[1]["rationale"] = "Require approval"
        proposal = call(client, token, "relay_propose_task_changes", projectId=project["id"],
                        operations=operations)["proposal"]
        assert proposal["operations"][1]["rationale"] == "Require approval"
        assert proposal["operations"][1]["workflowVersion"] == workflow["version"]


def test_owner_starts_workflow_only_after_dependency_and_still_approves(managed_env, plan):
    from test_workflow_progression import decision

    app, client, node, _, _, builder = managed_env
    url, body = stage(managed_env, plan)
    first, second = client.post(url, json=body).json()["tasks"]
    assert first["status"] == second["status"] == "backlog"
    runs = f"/api/v1/tasks/{second['id']}/runs"
    assert client.post(runs, json={}).json()["detail"] == "task_prerequisites_open"
    assert client.patch(f"/api/v1/tasks/{first['id']}", json={"status": "done"}).status_code == 200
    app.state.registry.register({
        **node, "sandboxId": node["id"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"],
        "capabilities": [*node["capabilities"], "round-result", "workflow-results", "project-reader-mcp"],
    })
    started = client.post(runs, json={})
    assert started.status_code == 202, started.text
    thread = client.get(f"/api/v1/threads/{started.json()['session']['id']}").json()
    assert thread["execution"]["blockingReason"] == "workflow_waiting_for_human"
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []
    approved = client.post(f"/api/v1/threads/{thread['id']}/workflow-decisions", json=decision(thread, "approve"))
    assert approved.status_code == 200, approved.text
    assert manager._take_command(app, node)["logicalAgentId"] == builder["id"]
