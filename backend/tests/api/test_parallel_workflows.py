"""Parallel workflow delivery, durable joins, and branch recovery."""
from copy import deepcopy

from relay.persistence.session.reducer import materialize_events

from test_team_workflows import workflow_world
from test_workflow_progression import decision, finish, start, take


def configure(app, node, payload):
    node = app.state.registry.register({
        **node, "sandboxId": node["id"], "token": "token_node_here",
        "protocolVersion": 1, "supportedAgents": ["codex", "claude"], "sandboxMode": "boxlite", "maxConcurrentRuns": 2,
        "capabilities": [*node["capabilities"], "parallel-workflow"],
    })
    first = payload["workflowSteps"][0]
    second = {**deepcopy(first), "id": "second", "agentId": payload["memberAgentIds"][1],
              "parallelWithPrevious": True}
    synthesis = {**deepcopy(first), "id": "synthesis"}
    review = {**deepcopy(second), "id": "review", "expectedOutputs": []}
    del review["parallelWithPrevious"]
    del review["expectedOutputs"]
    payload["workflowSteps"] = [first, second, synthesis, review]
    return node


def test_parallel_attempts_join_once_and_finish_after_review(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        first, second = take(registry, node)
        assert first["sessionId"] == second["sessionId"] == session["id"]
        assert first["workflowIsolation"] == second["workflowIsolation"]
        event = finish(registry, node, second, {"Design": "from second"})
        assert take(registry, node) == []
        registry.reap_stale_runs()
        finish(registry, node, first, {"Design": "from first"})
        registry.handle_event(node["id"], event, "token_node_here")
        synthesis, = take(registry, node)
        assert "from first" in synthesis["state"]["assignment_brief"]
        assert "from second" in synthesis["state"]["assignment_brief"]
        finish(registry, node, synthesis, {"Design": "combined result"})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "pass"})
        current = app.state.session_store.get_session(session["id"])
        assert current["status"] == "completed"
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]
        assert take(registry, node) == []


def test_parallel_retry_preserves_sibling_and_cancel_drains_every_attempt(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        first, second = take(registry, node)
        finish(registry, node, second, {}, roundResult=None)
        current = app.state.session_store.get_session(session["id"])
        url = f"/api/v1/threads/{session['id']}/workflow-decisions"
        retry = client.post(url, json=decision(current, "retry"))
        assert retry.status_code == 200, retry.text
        retried, = take(registry, node)
        assert retried["assignmentId"] != second["assignmentId"]
        cancelled = client.post(url, json=decision(retry.json(), "cancel"))
        assert cancelled.status_code == 200, cancelled.text
        assert {cmd["commandId"] for cmd in take(registry, node)} == {first["id"], retried["id"]}
        for command in (first, retried):
            finish(registry, node, command, {"Design": "late"})
        assert not app.state.daemon_store.list_active_run_requests(session_ids={session["id"]})
        assert take(registry, node) == []


def test_review_rework_runs_only_the_selected_branch_and_affected_successors(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        commands = {cmd["assignmentId"]: cmd for cmd in take(registry, node)}
        first, second, _, _ = session["workflowRuns"][0]["assignments"]
        finish(registry, node, commands[first["assignmentId"]], {"Design": "old calculation"})
        finish(registry, node, commands[second["assignmentId"]], {"Design": "original feedback"})
        synthesis, = take(registry, node)
        finish(registry, node, synthesis, {"Design": "initial report"})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "revise", "reviewFeedback": "Adjust the denominator."})
        current = app.state.session_store.get_session(session["id"])
        assert current["workflowRuns"][0]["status"] == "blocked"
        response = client.post(f"/api/v1/threads/{session['id']}/workflow-decisions",
                               json={**decision(current, "rework"), "redoStepId": first["workflowStepId"]})
        assert response.status_code == 200, response.text
        rerun, = take(registry, node)
        assert "Adjust the denominator." in rerun["state"]["assignment_brief"]
        finish(registry, node, rerun, {"Design": "revised calculation"})
        synthesis, = take(registry, node)
        brief = synthesis["state"]["assignment_brief"]
        assert "revised calculation" in brief
        assert "original feedback" in brief
        assert "old calculation" not in brief
        finish(registry, node, synthesis, {"Design": "revised report"})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "pass"})
        completed = app.state.session_store.get_session(session["id"])
        assert completed["status"] == "completed"
        results = completed["workflowRuns"][0]["attemptResults"]
        assert results[-2]["inputAssignmentIds"] == [second["assignmentId"], rerun["assignmentId"]]


def test_parallel_execution_lost_reconciles_only_the_affected_branch(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        first, second = take(registry, node)
        registry.handle_event(node["id"], {
            "type": "run.exit_unconfirmed", "commandId": first["id"], "sessionId": session["id"],
            "runId": first["runId"], "agent": first["agent"], "reason": "Cannot confirm process exit",
            "leaseId": first.get("leaseId"),
        }, "token_node_here")
        response = client.post(f"/api/v1/threads/{session['id']}/execution/reconcile")
        assert response.status_code == 200, response.text
        assert [item["commandId"] for item in app.state.daemon_store.list_active_runs(node["id"])] == [second["id"]]
        finish(registry, node, second, {"Design": "kept"})
        current = app.state.session_store.get_session(session["id"])
        assert current["workflowRuns"][0]["status"] == "blocked"
        assert any(event["type"] == "workflow.interrupted" and event["assignmentId"] == first["assignmentId"]
                   for event in current["events"])
