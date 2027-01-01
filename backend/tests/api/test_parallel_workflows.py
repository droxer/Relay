"""Parallel workflow delivery, durable joins, and branch recovery."""
from copy import deepcopy
from datetime import UTC, datetime, timedelta

import pytest

from relay.daemon_registry.workflow.requests import workflow_request_id
from relay.collaboration.workflow.parallel import parallel_output_manifest
from relay.persistence.session.reducer import materialize_events

from automation_helpers import DAILY_TRIGGERS
from task_setup import mark_task_ready
from test_scheduled_workflows import occurrence_of, tick, workflow_session
from test_task_workflows import start_task, take as take_task_commands
from test_team_workflows import workflow_world
from test_workflow_progression import decision, finish, refuse_capacity, start, take


def configure(app, node, payload):
    node = app.state.registry.register({
        **node, "sandboxId": node["id"], "token": "token_node_here",
        "protocolVersion": 1, "supportedAgents": ["codex", "claude"], "sandboxMode": "boxlite", "maxConcurrentRuns": 2,
        "capabilities": [*node["capabilities"], "parallel-workflow", "task-workspaces"],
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
        assert all("progress_file" not in cmd["state"] for cmd in (first, second))
        event = finish(registry, node, second, {"Design": "from second"})
        assert take(registry, node) == []
        registry.reap_stale_runs()
        finish(registry, node, first, {"Design": "from first"})
        registry.handle_event(node["id"], event, "token_node_here")
        synthesis, = take(registry, node)
        assert synthesis["state"]["progress_file"].endswith("/HANDOFF.md")
        assert "prior_agent_bridge" not in synthesis["state"]
        assert "from first" in synthesis["state"]["assignment_brief"]
        assert "from second" in synthesis["state"]["assignment_brief"]
        current = app.state.session_store.get_session(session["id"])["workflowRuns"][0]
        manifest = parallel_output_manifest(current, current["assignments"][2])
        assert manifest["conflicts"] == ["Design"]
        assert {item["content"] for item in manifest["outputs"]["Design"]} == {"from first", "from second"}
        assert {item["source"]["assignmentId"] for item in manifest["outputs"]["Design"]} == {
            first["assignmentId"], second["assignmentId"],
        }
        assert all(item["evidence"] for item in manifest["outputs"]["Design"])
        assert "Never silently overwrite" in synthesis["state"]["assignment_brief"]
        assert "workflowIsolation" not in synthesis
        finish(registry, node, synthesis, {"Design": "combined result"})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "pass"})
        current = app.state.session_store.get_session(session["id"])
        assert current["status"] == "completed"
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]
        assert take(registry, node) == []


def test_parallel_capacity_refusal_retries_only_the_refused_delivery(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        first, second = take(registry, node)
        before = app.state.session_store.get_session(session["id"])["workflowRuns"][-1]

        event = refuse_capacity(registry, node, first, "runtime-capacity")
        assert app.state.session_store.get_session(session["id"])["workflowRuns"][-1] == before
        registry.reap_stale_runs()
        retry, = take(registry, node)
        assert retry["id"] != first["id"]
        assert retry["runId"] != first["runId"]
        assert retry["assignmentId"] == first["assignmentId"]
        assert retry["workflowIsolation"] == first["workflowIsolation"]
        registry.handle_event(node["id"], event, "token_node_here")

        finish(registry, node, second, {"Design": "sibling result"})
        assert take(registry, node) == []
        finish(registry, node, retry, {"Design": "retried delivery result"})
        successor, = take(registry, node)
        assert "sibling result" in successor["state"]["assignment_brief"]
        assert "retried delivery result" in successor["state"]["assignment_brief"]
        current = app.state.session_store.get_session(session["id"])
        assert [result["status"] for result in current["workflowRuns"][-1]["attemptResults"]] == [
            "succeeded", "succeeded",
        ]
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]


def test_later_parallel_groups_respect_capacity_and_capture_separate_inputs(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        seed = payload["workflowSteps"][0]
        payload["workflowSteps"] = [
            {**seed, "id": step_id, "agentId": payload["memberAgentIds"][index % 2],
             **({"executionMode": "parallel"} if index in (2, 3, 6) else {}),
             **({"executionMode": "review"} if index == 8 else {})}
            for index, step_id in enumerate(("prepare", "a", "b", "c", "combine", "d", "e", "summarize", "verify", "publish"))
        ]
        del payload["workflowSteps"][8]["expectedOutputs"]
        session = start(client, payload)
        registry = app.state.registry
        run = session["workflowRuns"][0]
        assignments = run["assignments"]

        def next_steps(*indices):
            commands = {cmd["assignmentId"]: cmd for cmd in take(registry, node)}
            assert set(commands) == {assignments[i]["assignmentId"] for i in indices}
            return [commands[assignments[i]["assignmentId"]] for i in indices]

        prepare, = next_steps(0)
        assert "workflowIsolation" not in prepare
        finish(registry, node, prepare, {"Design": "prepared"})
        a, b = next_steps(1, 2)
        assert a["workflowIsolation"] == b["workflowIsolation"]
        assert "prepared" in b["state"]["assignment_brief"]
        finish(registry, node, b, {"Design": "branch B"})
        c, = next_steps(3)
        assert c["workflowIsolation"] == a["workflowIsolation"]
        assert "branch B" not in c["state"]["assignment_brief"]
        finish(registry, node, c, {"Design": "branch C"})
        next_steps()
        finish(registry, node, a, {"Design": "branch A"})
        combine, = next_steps(4)
        assert "workflowIsolation" not in combine
        assert all(f"branch {name}" in combine["state"]["assignment_brief"] for name in "ABC")
        finish(registry, node, combine, {"Design": "combined"})
        d, e = next_steps(5, 6)
        assert d["workflowIsolation"] == e["workflowIsolation"] != a["workflowIsolation"]
        finish(registry, node, d, {"Design": "branch D"})
        finish(registry, node, e, {"Design": "branch E"})
        summarize, = next_steps(7)
        finish(registry, node, summarize, {"Design": "summary"})
        verify, = next_steps(8)
        finish(registry, node, verify, {"reviewVerdict": "revise", "reviewFeedback": "Clarify D"})
        current = app.state.session_store.get_session(session["id"])
        url = f"/api/v1/threads/{session['id']}/workflow-decisions"
        request = decision(current, "rework")
        assert client.post(url, json={**request, "redoStepId": "publish"}).status_code == 409
        response = client.post(url, json={**request, "redoStepId": "d"})
        assert response.status_code == 200, response.text
        assignments = response.json()["workflowRuns"][0]["assignments"]
        retried_d, = next_steps(5)
        assert retried_d["workflowIsolation"] == d["workflowIsolation"]
        finish(registry, node, retried_d, {"Design": "clarified D"})
        summarize, = next_steps(7)
        assert "branch E" in summarize["state"]["assignment_brief"]
        assert "clarified D" in summarize["state"]["assignment_brief"]
        finish(registry, node, summarize, {"Design": "revised summary"})
        retried_verify, = next_steps(8)
        assert retried_verify["workflowIsolation"] != verify["workflowIsolation"]
        finish(registry, node, retried_verify, {"reviewVerdict": "pass"})
        publish, = next_steps(9)
        finish(registry, node, publish, {"Design": "published"})
        current = app.state.session_store.get_session(session["id"])
        assert current["status"] == "completed"
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]


@pytest.mark.parametrize("scope", ["project", "standalone"])
@pytest.mark.parametrize("entry", ["manual", "scheduler", "automation"])
def test_parallel_group_preserves_task_ownership_across_entry_points(monkeypatch, scope, entry):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        node = configure(app, node, payload)
        seed = payload["workflowSteps"][0]
        binding = {"projectId": project["id"]} if scope == "project" else {"computerId": project["computerId"]}
        response = client.post("/api/v1/workflows", json={
            **binding, "name": "Parallel task checks", "workflowSteps": [
                {**seed, "id": "prepare"},
                {**seed, "id": "inspect"},
                {**seed, "id": "verify", "executionMode": "parallel", "requiresApproval": True,
                 "agentId": payload["memberAgentIds"][1]},
                {**seed, "id": "combine"},
            ],
        })
        assert response.status_code == 201, response.text
        workflow = response.json()["workflow"]
        response = client.post("/api/v1/tasks", json={
            **binding, "title": "Run all checks", "assignedWorkflowId": workflow["id"],
            **({"isRoutine": True, "routineState": "active", "routineTriggers": DAILY_TRIGGERS}
               if entry == "automation" else {}),
        })
        assert response.status_code == 201, response.text
        task = response.json()
        if entry == "manual":
            session = start_task(client, task)
        else:
            if entry == "automation":
                assert app.state.task_scheduler.automations.tick(datetime.now(UTC) + timedelta(days=2)) >= 1
                task = occurrence_of(app, task["id"])
            else:
                mark_task_ready(client, task)
            assert tick(app).dispatched == 1
            _, session = workflow_session(app, task["id"])

        sid = session["id"]
        registry = app.state.registry
        request_id = workflow_request_id(session["workflowRuns"][0])
        owner = app.state.task_store.get_task(task["id"])["executionOwner"]
        assert owner["requestId"] == request_id
        prepare, = take_task_commands(registry, node)
        assert prepare["workspaceScope"]["taskId"] == task["id"]
        if scope == "standalone":
            assert prepare["workspaceSubpath"].startswith("tasks/")
        finish(registry, node, prepare, {"Design": "prepared"})
        inspect, = take_task_commands(registry, node)
        assert inspect["workflowIsolation"]
        assert inspect["workspaceSubpath"] == prepare["workspaceSubpath"]
        current, session = workflow_session(app, task["id"])
        assert current["status"] == "waiting_for_human"
        assert current["executionOwner"] == owner
        approved = client.post(f"/api/v1/threads/{sid}/workflow-decisions", json=decision(session, "approve"))
        assert approved.status_code == 200, approved.text
        verify, = take_task_commands(registry, node)
        assert verify["workflowIsolation"] == inspect["workflowIsolation"]
        assert verify["workspaceScope"]["taskId"] == task["id"]
        finish(registry, node, verify, {"Design": "verified"})
        assert take_task_commands(registry, node) == []
        finish(registry, node, inspect, {"Design": "inspected"})
        combine, = take_task_commands(registry, node)
        assert all(result in combine["state"]["assignment_brief"] for result in ("verified", "inspected"))
        finish(registry, node, combine, {"Design": "summary"})
        completed, session = workflow_session(app, task["id"])
        assert completed["status"] in ("done", "review")
        assert completed["executionOwner"] == owner
        assert completed["linkedSessionIds"] == [sid]
        assert session["status"] == "completed"
        assert app.state.daemon_store.active_run_request_for_task(task["id"]) is None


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


def test_failed_branch_retry_joins_current_version_with_successful_sibling(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, node, payload)
        session = start(client, payload)
        registry = app.state.registry
        first, second = take(registry, node)
        finish(registry, node, first, {"Design": "reusable sibling"})
        finish(registry, node, second, {"Design": "invalid failed output"}, roundResult=None)
        current = app.state.session_store.get_session(session["id"])
        response = client.post(f"/api/v1/threads/{session['id']}/workflow-decisions",
                               json=decision(current, "retry"))
        assert response.status_code == 200, response.text
        retried, = take(registry, node)
        assert retried["assignmentId"] != second["assignmentId"]
        assert retried["workflowIsolation"] == second["workflowIsolation"]
        finish(registry, node, retried, {"Design": "valid retry"})
        synthesis, = take(registry, node)
        run = app.state.session_store.get_session(session["id"])["workflowRuns"][0]
        manifest = parallel_output_manifest(run, run["assignments"][2])
        versions = manifest["outputs"]["Design"]
        assert manifest["conflicts"] == ["Design"]
        assert {item["content"] for item in versions} == {"reusable sibling", "valid retry"}
        assert {item["source"]["assignmentId"] for item in versions} == {
            first["assignmentId"], retried["assignmentId"],
        }
        assert sorted(item["source"]["workflowAttempt"] for item in versions) == [1, 2]
        assert "invalid failed output" not in synthesis["state"]["assignment_brief"]
        assert "workflowIsolation" not in synthesis
        finish(registry, node, synthesis, {"Design": "resolved"})
        review, = take(registry, node)
        finish(registry, node, review, {"reviewVerdict": "pass"})
        current = app.state.session_store.get_session(session["id"])
        assert current["status"] == "completed"
        assert materialize_events(current["events"])["workflowRuns"] == current["workflowRuns"]
