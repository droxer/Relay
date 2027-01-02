import pytest

from relay.persistence.task.reducer import materialize_task_events
from test_team_workflows import workflow_world
from test_workflow_progression import finish, take


def draft(project, payload):
    worker, reviewer = payload["memberAgentIds"]
    return {"title": "Ship", "projectId": project["id"], "assignedAgentId": worker,
            "acceptancePolicy": "ai",
            "aiAcceptance": {"agentId": reviewer, "maxReworks": 1, "criteria": "Check coverage"}}


@pytest.mark.parametrize("verdict", ["pass", "revise", "uncertain", None])
def test_ai_review_loop(monkeypatch, verdict):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        body = draft(project, payload)
        response = client.post("/api/v1/tasks/runs", json=body)
        assert response.status_code in (201, 202), response.text
        task = response.json()["task"]
        assert task["aiAcceptance"] == body["aiAcceptance"]
        registry = app.state.registry
        worker, = take(registry, node)
        finish(registry, node, worker, {"delivery": "Actual result"})
        check, = take(registry, node)
        assert "Actual result" in check["state"]["assignment_brief"]
        assert "Check coverage" in check["state"]["assignment_brief"]
        finish(registry, node, check, {"reviewVerdict": "revise", "reviewFeedback": "Missing tests"})
        assert app.state.task_store.get_task(task["id"])["aiReview"]["phase"] == "reworking"
        again, = take(registry, node)
        assert "Missing tests" in again["state"]["assignment_brief"]
        finish(registry, node, again, {})
        last, = take(registry, node)
        terminal = finish(registry, node, last, {"reviewVerdict": verdict, "reviewFeedback": "Final"} if verdict else {})
        registry.handle_event(node["id"], terminal, "token_node_here")
        result = app.state.task_store.get_task(task["id"])
        assert result["status"] == ("done" if verdict == "pass" else "review")
        assert materialize_task_events(result["events"])["aiAcceptance"] == body["aiAcceptance"]
        assert take(registry, node) == []
        path = "/api/v1/tasks/" + task["id"]
        review = client.get(path + "/review").json()
        assert review["acceptance"]["state"] == ("ai_passed" if verdict == "pass" else "pending_review")
        if verdict:
            assert review["acceptance"]["feedback"] == "Final"
        if verdict == "uncertain":
            accepted = client.patch(path, json={"status": "done", "reviewRevision": review["revision"]})
            assert accepted.status_code == 200, accepted.text
            assert client.get(path + "/review").json()["acceptance"]["state"] == "accepted"


def test_ai_settings_and_reassignment(monkeypatch):
    with workflow_world(monkeypatch) as (_, client, _, _, project, payload):
        body = draft(project, payload)
        settings = body.pop("aiAcceptance")
        for invalid in (None, {}, {"agentId": body["assignedAgentId"]}, {"agentId": "missing"},
                        {**settings, "maxReworks": True}, {**settings, "maxReworks": 10},
                        {**settings, "criteria": "x" * 2001}):
            response = client.post("/api/v1/tasks", json={**body, "aiAcceptance": invalid})
            assert response.status_code in (400, 409), response.text
        task = client.post("/api/v1/tasks", json={**body, "acceptancePolicy": "automatic"}).json()
        path = "/api/v1/tasks/" + task["id"]
        response = client.patch(path, json={"acceptancePolicy": "ai", "aiAcceptance": settings})
        assert response.status_code == 200, response.text
        assert response.json()["aiAcceptance"] == settings
        assert client.patch(path, json={"assignedAgentId": settings["agentId"]}).status_code == 409
        response = client.patch(path, json={"acceptancePolicy": "human"})
        assert response.status_code == 200 and "aiAcceptance" not in response.json()


def test_standalone_ai_acceptance(monkeypatch):
    from test_standalone_workflows import standalone_world
    from test_team_computer import _agent, _sync

    with standalone_world(monkeypatch) as (app, client, node, other, worker, body):
        reviewer = _agent(app, node, "Reviewer")
        _sync(app, node, other)
        response = client.post("/api/v1/tasks/runs", json={
            "title": "Deliver", "assignedAgentId": worker["id"], "computerId": body["computerId"],
            "acceptancePolicy": "ai", "aiAcceptance": {"agentId": reviewer["id"]},
        })
        assert response.status_code in (201, 202), response.text
        task = response.json()["task"]
        registry = app.state.registry
        command, = take(registry, node)
        finish(registry, node, command, {})
        check, = take(registry, node)
        finish(registry, node, check, {"reviewVerdict": "pass", "reviewFeedback": "Verified tests"})
        assert app.state.task_store.get_task(task["id"])["status"] == "done"
        run = app.state.session_store.get_session(check["sessionId"])["workflowRuns"][-1]
        assert [step["agentId"] for step in run["assignments"]] == [worker["id"], reviewer["id"]]
        assert run["loop"]["maxIterations"] == 4


def test_scheduler_keeps_ai_acceptance(monkeypatch):
    from task_setup import mark_task_ready
    from test_scheduled_workflows import tick

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        task = client.post("/api/v1/tasks", json=draft(project, payload)).json()
        mark_task_ready(client, task)
        assert tick(app).dispatched == 1
        registry = app.state.registry
        worker, = take(registry, node)
        finish(registry, node, worker, {})
        check, = take(registry, node)
        assert app.state.task_store.get_task(task["id"])["aiReview"]["phase"] == "reviewing"
        assert tick(app).dispatched == 0
        finish(registry, node, check, {"reviewVerdict": "pass", "reviewFeedback": "Tests passed"})
        assert app.state.task_store.get_task(task["id"])["status"] == "done"


def test_stale_review_cannot_pass_or_change_settings(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        body = draft(project, payload)
        created = client.post("/api/v1/tasks/runs", json=body).json()
        path = "/api/v1/tasks/" + created["task"]["id"]
        registry = app.state.registry
        worker, = take(registry, node)
        finish(registry, node, worker, {})
        check, = take(registry, node)
        assert not check["state"].get("resume_session_id")
        assert client.patch(path, json={"acceptancePolicy": "ai", "aiAcceptance": {
            **body["aiAcceptance"], "maxReworks": 5,
        }}).status_code == 409
        finish(registry, node, check, {}, roundResult={
            "runId": worker["runId"], "status": "done",
            "work": {"status": "done", "outputs": {"reviewVerdict": "pass", "reviewFeedback": "Old"}},
        })
        result = client.get(path).json()
        assert result["status"] == "review"
        assert result["aiReview"]["feedback"] == ""
