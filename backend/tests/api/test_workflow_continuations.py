"""Automatic continuation is a new attempt of the same frozen step."""
import pytest

from relay.persistence.session.reducer import materialize_events
from test_team_workflows import workflow_world
from test_task_workflows import take
from test_workflow_progression import decision, finish, start


def partial(registry, node, command, note="Implemented Gateway; next: pairing", **fields):
    return finish(registry, node, command, {}, roundResult={
        "runId": command["runId"], "status": "continue", "note": note,
    }, **fields)


@pytest.mark.parametrize("limit", [None, 0, 1])
def test_single_step_works_to_completion_with_or_without_another_attempt(monkeypatch, limit):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        step = payload["workflowSteps"][0]
        payload["workflowSteps"] = [step]
        if limit is not None:
            step["maxContinuations"] = limit
        sid = start(client, payload)["id"]
        registry = app.state.registry
        command, = take(registry, node)
        brief = command["state"]["assignment_brief"]
        assert "Complete all independently actionable work in this attempt" in brief
        if limit is None:
            assert "Automatic continuations remaining: 5" in brief
        if limit != 0:
            partial(registry, node, command, "Draft ready, verify constraints next")
            command, = take(registry, node)
            brief = command["state"]["assignment_brief"]
            assert "Draft ready" in brief
        if limit is None:
            assert "Automatic continuations remaining: 4" in brief
        else:
            assert "No automatic continuation remains" in brief
        finish(registry, node, command, {"Design": "Verified design"})
        assert take(registry, node) == []
        assert app.state.session_store.get_session(sid)["workflowRuns"][0]["status"] == "completed"


def test_continuation_keeps_progress_and_limits_manual_extension(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        payload["workflowSteps"][0].update(maxContinuations=1, maxRetries=1)
        sid = start(client, payload)["id"]
        registry = app.state.registry
        first, = take(registry, node)
        event = partial(registry, node, first)
        registry.handle_event(node["id"], event, "token_node_here")
        second, = take(registry, node)
        assert second["assignmentId"] != first["assignmentId"]
        assert "Implemented Gateway" in second["state"]["assignment_brief"]
        partial(registry, node, second, "Now finish tests")
        assert take(registry, node) == []
        session = app.state.session_store.get_session(sid)
        run = session["workflowRuns"][0]
        assert run["status"] == "blocked" and run["currentIndex"] == 0
        assert run["attemptResults"][-1]["continuationPause"] == "limit"
        path = f"/api/v1/threads/{sid}/workflow-decisions"
        body = {**decision(session, "resume"), "answer": "Focus on tests"}
        assert client.post(path, json=body).status_code == 200
        assert client.post(path, json=body).status_code == 409
        third, = take(registry, node)
        assert "Focus on tests" in third["state"]["assignment_brief"]
        partial(registry, node, third, "More work")
        assert take(registry, node) == []
        session = app.state.session_store.get_session(sid)
        assert materialize_events(session["events"])["workflowRuns"] == session["workflowRuns"]


@pytest.mark.parametrize("mode", ["pause", "stalled", "budget", "blocked", "gate"])
def test_continuation_stops_safely(monkeypatch, mode):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        step = payload["workflowSteps"][0]
        step.update(maxContinuations=5, requiresApproval=mode == "gate")
        if mode == "budget":
            step["continuationTokens"] = 100
        session = start(client, payload)
        sid = session["id"]
        path = f"/api/v1/threads/{sid}/workflow-decisions"
        registry = app.state.registry
        if mode == "gate":
            assert client.post(path, json=decision(session, "approve")).status_code == 200
        first, = take(registry, node)
        if mode == "pause":
            assert client.post(path, json=decision(session, "pause")).status_code == 200
        if mode == "blocked":
            finish(registry, node, first, {}, roundResult={"runId": first["runId"], "status": "blocked", "note": "Need access?"})
        else:
            partial(registry, node, first, tokenUsage={"input": 100, "output": 1, "total": 101})
        if mode == "stalled":
            for _ in range(2):
                command, = take(registry, node)
                partial(registry, node, command)
        assert take(registry, node) == []
        session = app.state.session_store.get_session(sid)
        run = session["workflowRuns"][0]
        if mode in ("blocked", "gate"):
            assert run["status"] == ("awaiting_input" if mode == "blocked" else "awaiting_approval")
            return
        assert run["attemptResults"][-1]["continuationPause"] == mode
        body = decision(session, "resume")
        if mode == "budget":
            assert client.post(path, json=body).status_code == 409
            assert client.post(path, json=decision(session, "retry")).status_code == 409
            body["extraTokens"] = 100
        assert client.post(path, json=body).status_code == 200
        resumed, = take(registry, node)
        finish(registry, node, resumed, {"Design": "finished"})
        assert app.state.session_store.get_session(sid)["workflowRuns"][0]["currentIndex"] == 1


def test_live_guidance_survives_failure_and_duplicate_is_rejected(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        payload["workflowSteps"][0].update(maxContinuations=1, maxRetries=1)
        session = start(client, payload)
        sid = session["id"]
        registry = app.state.registry
        first, = take(registry, node)
        path = f"/api/v1/threads/{sid}/workflow-decisions"
        guide = {**decision(session, "guide"), "answer": "Keep the same connection"}
        assert client.post(path, json=guide).status_code == 200
        assert client.post(path, json=guide).status_code == 409
        partial(registry, node, first)
        second, = take(registry, node)
        assert "Keep the same connection" in second["state"]["assignment_brief"]
        finish(registry, node, second, {}, exitCode=1)
        third, = take(registry, node)
        assert "Implemented Gateway" in third["state"]["assignment_brief"]
        partial(registry, node, third, "Next: dispatch")
        assert take(registry, node) == []
        run = app.state.session_store.get_session(sid)["workflowRuns"][0]
        assert run["attemptResults"][1]["autoRetry"] == 1
        assert run["attemptResults"][2]["continuationPause"] == "limit"


def test_parallel_continuation_does_not_rerun_siblings(monkeypatch):
    from test_parallel_workflows import configure

    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        for step in payload["workflowSteps"]:
            step["maxContinuations"] = 1
        sid = start(client, payload)["id"]
        registry = app.state.registry
        first, second = take(registry, node)
        finish(registry, node, second, {"Design": "sibling"})
        partial(registry, node, first)
        resumed, = take(registry, node)
        assert resumed["workflowIsolation"] == first["workflowIsolation"]
        partial(registry, node, resumed, "Finish design")
        session = app.state.session_store.get_session(sid)
        previous = session["workflowRuns"][0]["assignments"]
        assert take(registry, node) == []
        response = client.post(f"/api/v1/threads/{sid}/workflow-decisions", json=decision(session, "resume"))
        assert response.status_code == 200
        assert response.json()["workflowRuns"][0]["assignments"][2:] == previous[2:]
        final, = take(registry, node)
        finish(registry, node, final, {"Design": "continued"})
        join, = take(registry, node)
        assert "sibling" in join["state"]["assignment_brief"]
        assert "continued" in join["state"]["assignment_brief"]
        session = app.state.session_store.get_session(sid)
        assert materialize_events(session["events"])["workflowRuns"] == session["workflowRuns"]


@pytest.mark.parametrize("mode", ["unconfirmed", "no_start", "disabled", "nested_block", "wrong_run"])
def test_unsafe_or_disabled_reports_do_not_continue(monkeypatch, mode):
    from test_workflow_progression import take as poll

    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        payload["workflowSteps"][0].update(maxContinuations=0 if mode == "disabled" else 5)
        sid = start(client, payload)["id"]
        registry = app.state.registry
        command, = (poll if mode == "no_start" else take)(registry, node)
        report = {"runId": "stale" if mode == "wrong_run" else command["runId"], "status": "continue"}
        if mode == "nested_block":
            report["work"] = {"status": "blocked"}
        finish(registry, node, command, {}, roundResult=report, runtimeInputUnconfirmed=mode == "unconfirmed")
        assert take(registry, node) == []
        assert app.state.session_store.get_session(sid)["workflowRuns"][0]["status"] == "blocked"


def test_automatic_continuation_resets_on_review_loop(monkeypatch):
    from test_workflow_loops import loop_definition
    from test_workflow_step_retries import direct

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        fields = loop_definition(project, payload)
        fields["workflowSteps"][0].update(maxContinuations=1)
        sid = direct(client, fields)
        registry = app.state.registry
        for iteration in (1, 2):
            command, = take(registry, node)
            partial(registry, node, command)
            continued, = take(registry, node)
            finish(registry, node, continued, {"Design": "candidate"})
            review, = take(registry, node)
            finish(registry, node, review, {"Review": "checked", "reviewVerdict": "revise" if iteration == 1 else "pass",
                                            "reviewFeedback": "Check connection"})
        run = app.state.session_store.get_session(sid)["workflowRuns"][0]
        assert run["currentIndex"] == 2 and run["status"] == "awaiting_approval"
        assert [r["autoContinue"] for r in run["attemptResults"] if "autoContinue" in r] == [1, 1]


def test_task_budget_pause_and_approval_preserve_ownership(monkeypatch):
    from datetime import UTC, datetime, timedelta
    from relay.persistence import events
    from test_task_workflows import start_task, task_workflow

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        payload["workflowSteps"][0].update(maxContinuations=5, continuationMinutes=1, continuationTokens=500)
        task, _ = task_workflow(client, project, payload)
        sid = start_task(client, task)["id"]
        path = f"/api/v1/threads/{sid}/workflow-decisions"
        registry = app.state.registry
        first, = take(registry, node)
        with monkeypatch.context() as clock:
            clock.setattr(events, "now_iso", (datetime.now(UTC) + timedelta(seconds=70)).isoformat)
            partial(registry, node, first)
        session = app.state.session_store.get_session(sid)
        result = session["workflowRuns"][0]["attemptResults"][-1]
        assert result["requiredBudget"] == {"extraMinutes": 1, "extraTokens": 1}
        assert app.state.task_store.get_task(task["id"])["status"] == "blocked"
        body = {**decision(session, "resume"), "extraMinutes": 2}
        assert client.post(path, json=body).status_code == 409
        assert client.post(path, json={**body, "extraTokens": True}).status_code == 400
        assert client.post(path, json={**body, "extraTokens": 500}).status_code == 200
        resumed, = take(registry, node)
        partial(registry, node, resumed, "Testing", tokenUsage={"input": 20, "output": 10, "cacheRead": 2000})
        continued, = take(registry, node)
        finish(registry, node, continued, {"Design": "complete"})
        assert app.state.task_store.get_task(task["id"])["status"] == "waiting_for_human"
        session = app.state.session_store.get_session(sid)
        assert materialize_events(session["events"])["workflowRuns"] == session["workflowRuns"]


@pytest.mark.parametrize("field,value", [
    ("maxContinuations", True), ("maxContinuations", -1), ("maxContinuations", 11),
    ("continuationMinutes", 1.5), ("continuationTokens", "200"),
])
def test_reject_invalid_continuation_limits(monkeypatch, field, value):
    with workflow_world(monkeypatch) as (_, client, _, _, _, payload):
        payload["workflowSteps"][0][field] = value
        response = client.post("/api/v1/teams", json=payload)
        assert response.status_code == 400


@pytest.mark.parametrize("decision_kind", ["continue", "conflict", "question", "silent", "blocker"])
def test_development_fourth_attempt_requires_a_decision_before_review(monkeypatch, decision_kind):
    from test_workflow_loops import loop_definition
    from test_workflow_step_retries import direct

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        fields = loop_definition(project, payload)
        steps = fields["workflowSteps"]
        build, review, _ = steps
        review["repeatOnChanges"]["maxIterations"] = 5
        steps.insert(0, {**build, "id": "plan", "name": "Plan"})
        build.pop("expectedOutputs")
        sid = direct(client, fields)
        registry = app.state.registry
        plan, = take(registry, node)
        finish(registry, node, plan, {"Design": "Plan ready"})
        for i in range(3):
            command, = take(registry, node)
            partial(registry, node, command, f"Part {i} ready, UI remaining")
        fourth, = take(registry, node)
        report = {
            "continue": {"status": "continue", "note": "UI ready, tests remaining"},
            "conflict": {"status": "done", "work": {"status": "blocked"}},
            "question": {"status": "blocked", "note": "Which environment?"},
            "blocker": {"status": "done", "work": {"status": "blocked", "note": "Access denied"}},
            "silent": None,
        }[decision_kind]
        event = finish(registry, node, fourth, {}, agentLog="Tests pending",
                       roundResult={"runId": fourth["runId"], **report} if report else None)
        registry.handle_event(node["id"], event, "token_node_here")
        session = app.state.session_store.get_session(sid)
        run = session["workflowRuns"][0]
        assert materialize_events(session["events"])["workflowRuns"] == [run]
        assert run["currentIndex"] == 1 and run["loop"]["iteration"] == 1
        if decision_kind in ("continue", "conflict"):
            fifth, = take(registry, node)
            assert run["assignments"][1]["workflowAttempt"] == 5
            assert fifth["assignmentId"] == run["assignments"][1]["assignmentId"]
            finish(registry, node, fifth, {})
            reviewer, = take(registry, node)
            assert "reviewVerdict" in reviewer["state"]["workflow_expected_outputs"]
        else:
            assert take(registry, node) == []
            assert run["status"] == ("awaiting_input" if decision_kind == "question" else "blocked")
            if decision_kind == "silent":
                assert run["attemptResults"][-1]["reason"] == "workflow_result_missing"


@pytest.mark.parametrize("limit", [0, 5])
def test_empty_conflicting_decisions_cannot_loop_or_override_zero(monkeypatch, limit):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        payload["workflowSteps"][0].update(maxContinuations=limit, maxRetries=3)
        sid = start(client, payload)["id"]
        registry = app.state.registry
        for _ in range(2 if limit else 1):
            command, = take(registry, node)
            finish(registry, node, command, {}, roundResult={
                "runId": command["runId"], "status": "done", "work": {"status": "blocked"},
            })
        assert take(registry, node) == []
        run = app.state.session_store.get_session(sid)["workflowRuns"][0]
        assert run["status"] == "blocked"
        assert run["attemptResults"][-1].get("continuationPause") == ("stalled" if limit else None)
