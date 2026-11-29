"""Bounded reviews through the Workflow API, ledger, and command queue."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.persistence.session.reducer import materialize_events
from test_team_workflows import workflow_world
from test_standalone_workflows import create_definition, standalone_world
from test_workflow_progression import decision, finish, take


def loop_definition(project, payload):
    build, deploy = payload["workflowSteps"]
    review = {
        **build, "id": "review", "name": "Review", "agentId": payload["memberAgentIds"][1],
        "expectedOutputs": ["Review"],
        "repeatOnChanges": {"fromStepId": build["id"], "maxIterations": 2},
    }
    return {"name": "Build and review", "projectId": project["id"], "workflowSteps": [build, review, deploy]}


def start_loop(client, project, payload):
    response = client.post("/api/v1/workflows", json=loop_definition(project, payload))
    assert response.status_code == 201, response.text
    path = f"/api/v1/workflows/{response.json()['workflow']['id']}/runs"
    response = client.post(path, json={"requestId": str(uuid4()), "taskGoal": "Build until ready"})
    assert response.status_code == 201, response.text
    return response.json()


@pytest.mark.parametrize("verdict", ["pass", "revise", "missing", "missing feedback"])
def test_loop_restarts_with_fresh_attempts_and_bounded_results(monkeypatch, verdict):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        session = start_loop(client, project, payload)
        sid = session["id"]
        registry = app.state.registry
        build, = take(registry, node)
        finish(registry, node, build, {"Design": "candidate-one"})
        review, = take(registry, node)
        assert "candidate-one" in review["state"]["assignment_brief"]
        assert "reviewVerdict" in review["state"]["workflow_expected_outputs"]

        with monkeypatch.context() as patch:
            patch.setattr(registry, "_resume_workflow_admission", lambda _: None)
            terminal = finish(registry, node, review, {
                "Review": "Reviewed", "reviewVerdict": "revise", "reviewFeedback": "Fix the missing edge case.",
            })
        restarted = DaemonNodeRegistry(app.state.session_store, app.state.daemon_store,
                                      project_store=app.state.project_store)
        restarted.logical_assignment_validator = registry.logical_assignment_validator
        assert take(restarted, node) == []
        monkeypatch.setattr("relay.persistence.daemon.run_requests.now_iso",
                            lambda: (datetime.now(UTC) + timedelta(seconds=10)).isoformat())
        restarted.reap_stale_runs()
        restarted.handle_event(node["id"], terminal, "token_node_here")
        rebuilt, = take(restarted, node)
        assert rebuilt["assignmentId"] != build["assignmentId"]
        assert "Fix the missing edge case." in rebuilt["state"]["assignment_brief"]
        finish(restarted, node, rebuilt, {"Design": "candidate-two"})
        reviewed, = take(restarted, node)
        assert reviewed["assignmentId"] != review["assignmentId"]
        assert "candidate-two" in reviewed["state"]["assignment_brief"]
        assert "candidate-one" not in reviewed["state"]["assignment_brief"]
        outputs = {"Review": "Reviewed"}
        if verdict == "missing feedback":
            outputs["reviewVerdict"] = "revise"
        elif verdict != "missing":
            outputs.update(reviewVerdict=verdict, reviewFeedback="Reviewed the new candidate.")
        finish(restarted, node, reviewed, outputs)

        session = app.state.session_store.get_session(sid)
        run = session["workflowRuns"][0]
        assert run["loop"]["iteration"] == 2
        assert [attempt["loopIteration"] for attempt in run["attemptResults"]] == [1, 1, 2, 2]
        assert materialize_events(session["events"])["workflowRuns"] == session["workflowRuns"]
        assert take(restarted, node) == []
        if verdict == "pass":
            assert run["status"] == "awaiting_approval"
            response = client.post(f"/api/v1/threads/{sid}/workflow-decisions", json=decision(session, "approve"))
            assert response.status_code == 200, response.text
            deploy, = take(registry, node)
            assert "candidate-two" in deploy["state"]["assignment_brief"]
            assert "candidate-one" not in deploy["state"]["assignment_brief"]
            finish(registry, node, deploy, {"URL": "Shipped"})
            assert app.state.session_store.get_session(sid)["status"] == "completed"
        else:
            assert run["status"] == "blocked"
            assert run["attemptResults"][-1]["reason"] == {
                "revise": "workflow_loop_limit_reached",
                "missing": "workflow_review_verdict_required",
                "missing feedback": "workflow_review_feedback_required",
            }[verdict]
            if verdict == "revise":
                response = client.post(f"/api/v1/threads/{sid}/workflow-decisions", json=decision(session, "retry"))
                assert response.status_code == 200, response.text
                retried, = take(registry, node)
                assert "Reviewed the new candidate." in retried["state"]["assignment_brief"]
                assert "Fix the missing edge case." not in retried["state"]["assignment_brief"]


def test_loop_definition_can_be_removed_and_requires_an_earlier_step(monkeypatch):
    with workflow_world(monkeypatch) as (_, client, _, _, project, payload):
        body = loop_definition(project, payload)
        for change in ({"fromStepId": "review"}, {"maxIterations": True}, {"maxIterations": 11}):
            invalid = loop_definition(project, payload)
            invalid["workflowSteps"][1]["repeatOnChanges"].update(change)
            assert client.post("/api/v1/workflows", json=invalid).status_code == 400
        response = client.post("/api/v1/workflows", json=body)
        assert response.status_code == 201, response.text
        workflow = response.json()["workflow"]
        path = f"/api/v1/workflows/{workflow['id']}"
        changes = {"byId": {"review": {"repeatOnChanges": None}}}
        response = client.patch(path + "?view=update", json={
            "expectedVersion": workflow["version"], "workflowStepChanges": changes,
        })
        assert response.status_code == 200, response.text
        assert response.json()["workflowUpdate"]["workflowStepChanges"] == changes
        assert "repeatOnChanges" not in client.get(path).json()["workflow"]["workflowSteps"][1]


def test_standalone_task_loop_requests_fresh_approval(monkeypatch):
    with standalone_world(monkeypatch) as (app, client, node, _, _, body):
        build, = body["workflowSteps"]
        body["workflowSteps"].append({
            **build, "id": "review", "name": "Review", "requiresApproval": False,
            "repeatOnChanges": {"fromStepId": build["id"], "maxIterations": 2},
        })
        workflow = create_definition(client, body)
        response = client.post("/api/v1/tasks", json={
            "title": "Run with approval", "computerId": body["computerId"], "assignedWorkflowId": workflow["id"],
        })
        assert response.status_code == 201, response.text
        task_id = response.json()["id"]
        response = client.post(f"/api/v1/tasks/{task_id}/runs", json={})
        assert response.status_code == 202, response.text
        session = response.json()["session"]
        sid = session["id"]
        path = f"/api/v1/threads/{sid}/workflow-decisions"
        approval = decision(session, "approve")
        assert client.post(path, json=approval).status_code == 200
        registry = app.state.registry
        build, = take(registry, node)
        finish(registry, node, build, {})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "revise", "reviewFeedback": "Handle an empty input."})
        waiting = app.state.session_store.get_session(sid)
        assert waiting["workflowRuns"][0]["status"] == "awaiting_approval"
        assert app.state.task_store.get_task(task_id)["status"] == "waiting_for_human"
        assert take(registry, node) == []
        assert client.post(path, json=approval).status_code == 409
        assert client.post(path, json=decision(waiting, "approve")).status_code == 200
        rebuilt, = take(registry, node)
        assert "Handle an empty input." in rebuilt["state"]["assignment_brief"]
        finish(registry, node, rebuilt, {})
        reviewed, = take(registry, node)
        finish(registry, node, reviewed, {"reviewVerdict": "pass"})
        assert app.state.session_store.get_session(sid)["workflowRuns"][0]["status"] == "completed"
        assert app.state.task_store.get_task(task_id)["status"] == "review"
