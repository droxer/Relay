"""Per-step suggestions survive advancement, blocked attempts, and replay."""
import pytest

from relay.persistence.session.reducer import materialize_events
from test_parallel_workflows import configure
from test_team_workflows import workflow_world
from test_workflow_progression import finish, start, take


@pytest.mark.parametrize("outcome", ["succeeded", "failed", "question"])
def test_workflow_keeps_step_suggestions_without_changing_progression(monkeypatch, outcome):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        session = start(client, payload)
        command, = take(app.state.registry, node)
        assert command["state"]["next_steps_file"] == ".relay/next-steps.json"
        patch = {}
        if outcome == "failed":
            patch = {"exitCode": 1}
        elif outcome == "question":
            patch = {"roundResult": {"runId": command["runId"], "status": "blocked",
                                     "note": "Which region?", "options": ["eu", "us"]}}
        event = finish(app.state.registry, node, command, {"Design": "design.md"},
                       nextSteps=[" Review  design ", "Review design", 7], **patch)
        # Retried delivery must not duplicate the completion or lose suggestions.
        app.state.registry.handle_event(node["id"], event, "token_node_here")
        current = app.state.session_store.get_session(session["id"])
        run = current["workflowRuns"][0]
        result, = run["attemptResults"]
        assert result["nextSteps"] == ["Review design"]
        assert current["agentRuns"][0]["nextSteps"] == ["Review design"]
        assert run["status"] == {"succeeded": "awaiting_approval", "failed": "blocked",
                                 "question": "awaiting_input"}[outcome]
        if outcome == "question":
            assert result["options"] == ["eu", "us"]
        replay = materialize_events(current["events"])
        assert replay["agentRuns"] == current["agentRuns"]
        assert replay["workflowRuns"] == current["workflowRuns"]
        response = client.get(f"/api/v1/threads/{session['id']}?view=workflow")
        assert response.status_code == 200, response.text
        assert response.json()["workflowRuns"][0]["attemptResults"][0]["nextSteps"] == ["Review design"]


def test_parallel_readonly_steps_collect_separate_suggestions(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        first, second = take(app.state.registry, node)
        for command, suggestion in ((second, "Inspect second result"), (first, "Inspect first result")):
            assert command["workflowIsolation"]
            assert command["state"]["next_steps_file"] == ".relay/next-steps.json"
            finish(app.state.registry, node, command, {"Design": "design.md"}, nextSteps=[suggestion])
        current = app.state.session_store.get_session(session["id"])
        assert [item["nextSteps"] for item in current["workflowRuns"][0]["attemptResults"]] == [
            ["Inspect second result"], ["Inspect first result"],
        ]
        synthesis, = take(app.state.registry, node)
        assert synthesis["assignmentId"] not in {first["assignmentId"], second["assignmentId"]}
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]
