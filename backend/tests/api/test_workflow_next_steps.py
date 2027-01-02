"""Only final Workflow steps request and record follow-up suggestions."""
import pytest

from relay.persistence.session.reducer import materialize_events
from test_parallel_workflows import configure
from test_task_workflows import start_task, task_workflow, take as take_task
from test_team_workflows import workflow_world
from test_workflow_progression import finish, start, take


@pytest.mark.parametrize("outcome", ["succeeded", "failed", "question"])
def test_intermediate_task_step_ignores_suggestions_without_changing_progression(monkeypatch, outcome):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        task, _ = task_workflow(client, project, payload)
        session = start_task(client, task)
        command, = take_task(app.state.registry, node)
        assert "next_steps_file" not in command["state"]
        patch = {}
        if outcome == "failed":
            patch = {"exitCode": 1}
        elif outcome == "question":
            patch = {"roundResult": {"runId": command["runId"], "status": "blocked",
                                     "note": "Which region?", "options": ["eu", "us"]}}
        event = finish(app.state.registry, node, command, {"Design": "design.md"},
                       nextSteps=["Review design"], **patch)
        # Duplicate delivery from an older daemon must also ignore suggestions.
        app.state.registry.handle_event(node["id"], event, "token_node_here")
        current = app.state.session_store.get_session(session["id"])
        run = current["workflowRuns"][0]
        result, = run["attemptResults"]
        assert "nextSteps" not in result
        assert "nextSteps" not in current["agentRuns"][0]
        assert run["status"] == {"succeeded": "awaiting_approval", "failed": "blocked",
                                 "question": "awaiting_input"}[outcome]
        if outcome == "question":
            assert result["options"] == ["eu", "us"]
        replay = materialize_events(current["events"])
        assert replay["agentRuns"] == current["agentRuns"]
        assert replay["workflowRuns"] == current["workflowRuns"]
        response = client.get(f"/api/v1/threads/{session['id']}?view=workflow")
        assert response.status_code == 200, response.text
        assert "nextSteps" not in response.json()["workflowRuns"][0]["attemptResults"][0]


def test_single_step_task_keeps_final_suggestions(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        payload["workflowSteps"] = payload["workflowSteps"][:1]
        task, _ = task_workflow(client, project, payload)
        session = start_task(client, task)
        command, = take_task(app.state.registry, node)
        assert command["state"]["next_steps_file"] == ".relay/next-steps.json"
        finish(app.state.registry, node, command, {"Design": "design.md"}, nextSteps=["Review design"])
        current = app.state.session_store.get_session(session["id"])
        assert current["status"] == "completed"
        assert current["agentRuns"][0]["nextSteps"] == ["Review design"]
        assert current["workflowRuns"][0]["attemptResults"][0]["nextSteps"] == ["Review design"]


def test_parallel_branches_and_synthesis_leave_suggestions_to_final_review(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        first, second = take(registry, node)
        for command in (second, first):
            assert command["workflowIsolation"]
            assert "next_steps_file" not in command["state"]
            finish(registry, node, command, {"Design": "design.md"}, nextSteps=["Inspect branch"])
        synthesis, = take(registry, node)
        assert "next_steps_file" not in synthesis["state"]
        finish(registry, node, synthesis, {"Design": "combined"})
        review, = take(registry, node)
        assert review["state"]["next_steps_file"] == ".relay/next-steps.json"
        finish(registry, node, review, {"reviewVerdict": "pass"}, nextSteps=[" Tag  release ", "Tag release", 7])
        current = app.state.session_store.get_session(session["id"])
        results = current["workflowRuns"][0]["attemptResults"]
        assert [item.get("nextSteps") for item in results] == [None, None, None, ["Tag release"]]
        assert current["agentRuns"][-1]["nextSteps"] == ["Tag release"]
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]


@pytest.mark.parametrize("decision_only", [True, False])
def test_parallel_final_steps_can_each_suggest_follow_ups(monkeypatch, decision_only):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        first, second = payload["workflowSteps"][:2]
        del second["parallelWithPrevious"]
        second["executionMode"] = "parallel"
        if decision_only:
            for step in (first, second):
                step.pop("expectedOutputs", None)
        payload["workflowSteps"] = [first, second]
        session = start(client, payload)
        registry = app.state.registry
        left, right = take(registry, node)
        for command, suggestion in ((right, "Inspect right"), (left, "Inspect left")):
            assert command["state"]["next_steps_file"] == ".relay/next-steps.json"
            finish(registry, node, command, {"Design": "design.md"}, nextSteps=[suggestion],
                   **({"roundResult": {"status": "done", "runId": command["runId"]}} if decision_only else {}))
        current = app.state.session_store.get_session(session["id"])
        assert [item["nextSteps"] for item in current["workflowRuns"][0]["attemptResults"]] == [
            ["Inspect right"], ["Inspect left"],
        ]
        expected = "unverified" if decision_only else "reported_done"
        assert current["workOutcome"] == materialize_events(current["events"])["workOutcome"] == expected
