"""Step retries preserve loop progress, gates, sibling results and the Task owner."""
from uuid import uuid4

import pytest

from relay.persistence.session.reducer import materialize_events
from test_parallel_workflows import configure
from test_task_workflows import _run_to_review, start_task, take, task_workflow
from test_team_workflows import workflow_world
from test_workflow_loops import loop_definition
from test_workflow_progression import ask, decision, finish, start, take as poll


def direct(client, fields):
    saved = client.post("/api/v1/workflows", json=fields)
    assert saved.status_code == 201, saved.text
    run = client.post(f"/api/v1/workflows/{saved.json()['workflow']['id']}/runs",
                      json={"requestId": str(uuid4()), "taskGoal": "Run checks"})
    assert run.status_code == 201, run.text
    return run.json()["id"]


def test_retry_budget_is_per_step_per_iteration_and_replay_is_stable(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        fields = loop_definition(project, payload)
        for step in fields["workflowSteps"]:
            step["maxRetries"] = 1
        sid = direct(client, fields)
        registry = app.state.registry
        for iteration in (1, 2):
            build, = take(registry, node)
            failed = finish(registry, node, build, {}, exitCode=1)
            registry.handle_event(node["id"], failed, "token_node_here")
            retry, = take(registry, node)
            assert retry["assignmentId"] != build["assignmentId"]
            assert "Previous attempt" in retry["state"]["assignment_brief"]
            assert f"iteration {iteration} of 2" in retry["state"]["assignment_brief"]
            if iteration == 2:
                assert "Fix issue" in retry["state"]["assignment_brief"]
            finish(registry, node, retry, {"Design": "candidate"})
            review, = take(registry, node)
            finish(registry, node, review, {"Review": "missing verdict"})
            recheck, = take(registry, node)
            finish(registry, node, recheck, {"Review": "failed", "reviewVerdict": "revise",
                                             "reviewFeedback": "Fix issue"})
        assert take(registry, node) == []
        session = app.state.session_store.get_session(sid)
        run = session["workflowRuns"][0]
        assert run["status"] == "blocked"
        assert run["attemptResults"][-1]["reason"] == "workflow_loop_limit_reached"
        assert [r["loopIteration"] for r in run["attemptResults"]] == [1] * 4 + [2] * 4
        assert materialize_events(session["events"])["workflowRuns"] == [run]


def test_approval_retry_requires_new_gate_and_stops_after_limit(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        payload["workflowSteps"][0].update(maxRetries=1, requiresApproval=True)
        task, _ = task_workflow(client, project, payload)
        session = start_task(client, task)
        sid = session["id"]
        owner = app.state.task_store.get_task(task["id"])["executionOwner"]
        for attempt in (1, 2):
            gate = decision(session, "approve")
            assert gate["workflowAttempt"] == attempt
            url = f"/api/v1/threads/{sid}/workflow-decisions"
            assert client.post(url, json=gate).status_code == 200
            command, = take(app.state.registry, node)
            finish(app.state.registry, node, command, {})
            assert take(app.state.registry, node) == []
            session = app.state.session_store.get_session(sid)
            assert client.post(url, json=gate).status_code == 409
        assert session["workflowRuns"][0]["status"] == "blocked"
        assert app.state.task_store.get_task(task["id"])["executionOwner"] == owner
        assert client.post(url, json=decision(session, "retry")).status_code == 200


def test_parallel_auto_retry_preserves_sibling_and_join(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        for step in payload["workflowSteps"]:
            step["maxRetries"] = 1
        sid = start(client, payload)["id"]
        registry = app.state.registry
        first, second = take(registry, node)
        finish(registry, node, second, {"Design": "sibling"})
        finish(registry, node, first, {}, type="run.failed", exitCode=1)
        retry, = take(registry, node)
        assert retry["workflowIsolation"] == first["workflowIsolation"]
        finish(registry, node, retry, {"Design": "fixed"})
        join, = take(registry, node)
        assert "sibling" in join["state"]["assignment_brief"]
        finish(registry, node, join, {"Design": "joined"})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "revise", "reviewFeedback": "Redo"})
        assert take(registry, node) == []
        session = app.state.session_store.get_session(sid)
        assert session["workflowRuns"][0]["status"] == "blocked"
        assert materialize_events(session["events"])["workflowRuns"] == session["workflowRuns"]


def test_parallel_answer_replaces_stale_question_with_sibling_approval(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        node = configure(app, node, payload)
        payload["workflowSteps"][0]["maxRetries"] = 1
        payload["workflowSteps"][1]["requiresApproval"] = True
        task, _ = task_workflow(client, project, payload)
        sid = start_task(client, task)["id"]
        registry = app.state.registry
        first, = take(registry, node)
        ask(registry, node, first)
        assert take(registry, node) == []
        session = app.state.session_store.get_session(sid)
        response = client.post(f"/api/v1/threads/{sid}/workflow-decisions",
                               json={**decision(session, "answer"), "answer": "Staging"})
        assert response.status_code == 200
        retry, = take(registry, node)
        finish(registry, node, retry, {"Design": "done"})
        waiting = client.get(f"/api/v1/tasks/{task['id']}").json()["awaiting"]
        assert waiting["kind"] == "approval"
        assert waiting["nextAgentId"] == payload["memberAgentIds"][1]


def test_rerun_uses_new_goal_and_pins_each_runs_project_context(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        task, _ = task_workflow(client, project, payload, acceptancePolicy="human")
        sid = start_task(client, task)["id"]
        _run_to_review(app, client, node, sid)
        project = app.state.project_store.update_project(project["id"], {"context": "Check ABC"},
                                                        expected_version=project["version"])
        assert client.patch(f"/api/v1/tasks/{task['id']}", json={"status": "assigned", "title": "New goal"}).status_code == 200
        assert start_task(client, task)["id"] == sid
        registry = app.state.registry
        first, = take(registry, node)
        assert first["state"]["task_goal"] == first["taskGoal"] == "New goal"
        assert "Check ABC" in first["state"]["project_brief"]
        assert first["state"]["project_reader"]["projectId"] == project["id"]
        app.state.project_store.update_project(project["id"], {"context": "Next run only"},
                                               expected_version=project["version"])
        finish(registry, node, first, {"Design": "ok"})
        gate = decision(app.state.session_store.get_session(sid), "approve")
        assert client.post(f"/api/v1/threads/{sid}/workflow-decisions", json=gate).status_code == 200
        second, = take(registry, node)
        assert second["state"]["project_brief"] == first["state"]["project_brief"]
        assert second["state"]["task_goal"] == "New goal"


@pytest.mark.parametrize("invalid", [-1, 4, True, 1.5, "1", None])
def test_invalid_retry_budget_is_rejected(monkeypatch, invalid):
    with workflow_world(monkeypatch) as (_, client, _, _, project, payload):
        fields = loop_definition(project, payload)
        fields["workflowSteps"][0]["maxRetries"] = invalid
        assert client.post("/api/v1/workflows", json=fields).status_code == 400


@pytest.mark.parametrize("event", [
    {"type": "run.failed", "exitCode": 1, "error": "Daemon lost agent output: disconnected"},
    {"type": "run.failed", "exitCode": 1, "runtimeInputUnconfirmed": True},
    {"type": "run.cancelled"},
])
def test_uncertain_exit_or_cancellation_does_not_start_another_attempt(monkeypatch, event):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        payload["workflowSteps"][0]["maxRetries"] = 3
        sid = start(client, payload)["id"]
        command, = take(app.state.registry, node)
        finish(app.state.registry, node, command, {}, **event)
        assert take(app.state.registry, node) == []
        assert app.state.session_store.get_session(sid)["workflowRuns"][0]["assignments"][0]["workflowAttempt"] == 1


@pytest.mark.parametrize(("limit", "executed"), [(0, True), (3, False), (3, True)])
def test_only_confirmed_failures_consume_the_configured_budget(monkeypatch, limit, executed):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        payload["workflowSteps"][0]["maxRetries"] = limit
        sid = start(client, payload)["id"]
        registry = app.state.registry
        commands = take if executed else poll
        retries = limit if executed else 0
        for _ in range(1 + retries):
            command, = commands(registry, node)
            finish(registry, node, command, {}, type="run.failed", exitCode=1)
        assert poll(registry, node) == []
        run = app.state.session_store.get_session(sid)["workflowRuns"][0]
        assert run["status"] == "blocked"
        assert [r.get("autoRetry") for r in run["attemptResults"]] == [*range(1, retries + 1), None]


def test_workflow_snapshot_release_requires_node_and_parent_settlement(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, other, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        first, second = take(app.state.registry, node)
        parent = first["workflowIsolation"]["parentRequestId"]

        def released(computer, token):
            response = client.post(f"/api/v1/daemon-nodes/{computer['id']}/heartbeat",
                                   headers={"Authorization": f"Bearer {token}"},
                                   json={"workflowSnapshotRequests": [parent]})
            assert response.status_code == 200, response.text
            return response.json()["settledWorkflowRequests"]

        assert released(node, "token_node_here") == []
        assert client.post(f"/api/v1/threads/{session['id']}/workflow-decisions",
                           json=decision(session, "cancel")).status_code == 200
        assert released(node, "token_node_here") == []
        for command in (first, second):
            finish(app.state.registry, node, command, {"Design": "late"})
        assert released(node, "token_node_here") == [parent]
        assert released(other, "token_node_there") == []
