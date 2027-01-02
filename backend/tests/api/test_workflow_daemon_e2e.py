"""Loopback backend + real daemon workflow delivery, with a deterministic runtime."""
import asyncio
import json
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from automation_helpers import DAILY_TRIGGERS
from daemon_e2e import DaemonE2E, eventually
from relay.core.timestamps import iso_epoch_ms
from test_workflow_progression import decision


@pytest.fixture
def workflow_daemon(tmp_path, monkeypatch):
    h = DaemonE2E(tmp_path, monkeypatch, daemon_options={"commandPollWaitMs": 100})
    try:
        h.setup()
        h.stop_daemon()
        h.profile["workflow"] = True
        (h.root / "profile.json").write_text(json.dumps(h.profile))
        h.start_daemon()
        h.wait_for_daemon()
        yield h
    finally:
        h.close()


def workflow_fields(h):
    return {
        "name": "Ship in order", "projectId": h.project["id"],
        "workflowSteps": [
            {"id": name, "name": name, "agentId": h.agent["id"], "instructions": f"Do {name}",
             "expectedOutputs": [f"{name} report"], "acceptanceCriteria": ["Record evidence"],
             "requiresApproval": name == "deploy"}
            for name in ("design", "build", "verify", "deploy")
        ],
    }


def team(h):
    return h.post("/teams", {**workflow_fields(h), "leadAgentId": h.agent["id"],
                             "memberAgentIds": [h.agent["id"]]}, 201)["team"]


def start(h, workflow):
    return h.post(f"/teams/{workflow['id']}/workflow-runs", {
        "requestId": str(uuid4()), "taskGoal": "Exercise four workflow steps",
    }, 201)


def wait_for(h, sid, index, status):
    def check():
        session = h.session(sid)
        run = session["workflowRuns"][0]
        return session if run["currentIndex"] == index and run["status"] == status else None
    return eventually(check)


@pytest.mark.integration
def test_daemon_delivers_review_feedback_and_completes_a_loop(workflow_daemon):
    h = workflow_daemon
    _, build, review, _ = workflow_fields(h)["workflowSteps"]
    review["expectedOutputs"] = ["review report"]
    review["repeatOnChanges"] = {"fromStepId": build["id"], "maxIterations": 2}
    workflow = h.post("/workflows", {
        "name": "Repeat until verified", "projectId": h.project["id"], "workflowSteps": [build, review],
    }, 201)["workflow"]
    session = h.post(f"/workflows/{workflow['id']}/runs", {
        "requestId": str(uuid4()), "taskGoal": "Build and verify",
    }, 201)
    sid = session["id"]
    completed = wait_for(h, sid, 1, "completed")["workflowRuns"][0]
    assert [item["loopIteration"] for item in completed["attemptResults"]] == [1, 1, 2, 2]
    assert completed["attemptResults"][-1]["outputs"]["reviewVerdict"] == "pass"
    launches = [item for item in h.traces() if item["kind"] == "launch" and item["sessionId"] == sid]
    assert len(launches) == 4
    assert "Cover the empty input case." in launches[2]["brief"]


@pytest.mark.integration
@pytest.mark.parametrize("entry", [
    "project", "task", "independent", "independent_task",
    "independent_manual", "independent_schedule", "standalone_task",
])
def test_daemon_workflow_failure_retry_gate_restart_and_frozen_definition(workflow_daemon, entry):
    h = workflow_daemon
    standalone = entry == 'standalone_task'
    independent = entry.startswith("independent") or standalone
    automation = entry.endswith(("_manual", "_schedule"))
    if entry == "task":
        # A Project Task names its own Project Workflow, never a Team.
        workflow = h.post(
            "/workflows",
            {**workflow_fields(h), "projectId": h.project["id"]},
            201,
        )["workflow"]
    else:
        workflow = (
            h.post("/workflows", (
                {key: value for key, value in workflow_fields(h).items() if key != 'projectId'}
                | {'computerId': h.project['computerId']} if standalone else workflow_fields(h)
            ), 201)["workflow"]
            if independent else team(h)
        )
    task = None
    routine = None
    if entry == "independent":
        assert h.ctx.team_store.list_teams() == []
        session = h.post(f"/workflows/{workflow['id']}/runs", {
            "requestId": str(uuid4()), "taskGoal": "Exercise independent steps",
        }, 201)
        assert not session.get("teamId")
    elif entry == "task" or independent:
        # Every Project Task here names a Workflow; none names a Team.
        task = h.post("/tasks", {"title": "Ship Task workflow",
                                  **({'computerId': h.project['computerId']} if standalone else {'projectId': h.project['id']}),
                                  "assignedWorkflowId": workflow["id"],
                                  **({"isRoutine": True, "routineState": "active",
                                      "routineTriggers": DAILY_TRIGGERS} if automation else {})}, 201)
        if automation:
            routine = task
        if entry.endswith("_schedule"):
            scheduler = h.scheduler()
            scheduler.automations.tick(datetime.now(UTC) + timedelta(days=2))
            asyncio.run(scheduler.tick())
            task, = [item for item in h.ctx.task_store.list_tasks() if item.get("sourceRoutineId") == routine["id"]]
            sid, = task["linkedSessionIds"]
            session = h.session(sid)
        else:
            result = h.post(f"/tasks/{task['id']}/runs", {}, 202)
            assert result["dispatch"]["state"] == "started", result
            session = result["session"]
            task = result["task"]
        if independent:
            assert not session.get("teamId")
            assert h.ctx.team_store.list_teams() == []
        if standalone:
            assert not session.get('projectId')
            assert session['workspaceLayout'] == 'task'
            assert session['workspaceSubpath'] == f"tasks/{task['id']}"
    else:
        session = start(h, workflow)
    sid = session["id"]
    owner = h.ctx.task_store.get_task(task["id"])["executionOwner"] if task else None
    blocked = wait_for(h, sid, 2, "blocked")
    assert blocked["workflowRuns"][0]["attemptResults"][-1]["reason"] == "workflow_outputs_required"
    assert len([item for item in h.traces() if item["kind"] == "launch"]) == 3
    assert not h.ctx.daemon_store.list_active_runs(h.node_id)

    edit_path = f"/api/v1/workflows/{workflow['id']}" if independent or entry == "task" else f"/api/v1/teams/{workflow['id']}"
    edited = h.client.patch(edit_path, json={
        "workflowSteps": list(reversed(workflow["workflowSteps"])),
    })
    assert edited.status_code == 200, edited.text
    h.stop_server()
    restarted_at = time.time_ns() // 1_000_000
    h.restart_server()
    restored = h.session(sid)
    assert restored["workflowRuns"] == blocked["workflowRuns"]

    def ready_for_retry():
        # A delayed response from the old server can reach the daemon after shutdown.
        # Only the new registry can confirm a fresh poll and a ready runtime.
        node = h.ctx.registry.get(h.node_id) or {}
        return (
            (iso_epoch_ms(node.get("lastPollAt")) or 0) > restarted_at
            and h.ctx.registry.is_dispatchable(h.node_id)
            and node.get("agents", {}).get(h.executor_kind) == "ready"
        )

    eventually(ready_for_retry)
    url = f"/threads/{sid}/workflow-decisions"
    retry = decision(restored, "retry")
    h.post(url, retry, 200)
    gated = wait_for(h, sid, 3, "awaiting_approval")
    assert h.client.post("/api/v1" + url, json=retry).status_code == 409
    assert len([item for item in h.traces() if item["kind"] == "launch"]) == 4
    assert not h.ctx.daemon_store.list_active_runs(h.node_id)
    approve = decision(gated, "approve")
    h.post(url, approve, 200)
    completed = h.settled(sid, 5)
    assert h.client.post("/api/v1" + url, json=approve).status_code == 409
    run = completed["workflowRuns"][0]
    assert [item["workflowStepId"] for item in run["attemptResults"]] == ["design", "build", "verify", "verify", "deploy"]
    assert [item["workflowAttempt"] for item in run["attemptResults"]] == [1, 1, 1, 2, 1]
    assert [step["id"] for step in run["teamSnapshot"]["workflowSteps"]] == ["design", "build", "verify", "deploy"]
    launches = [item for item in h.traces() if item["kind"] == "launch"]
    assert "design report" in launches[1]["brief"]
    assert "Previous attempt: The report was missing a required named output" in launches[3]["brief"]
    assert "Previous attempt:" not in launches[-1]["brief"]
    assert "verify report" in launches[-1]["brief"]
    assert not h.ctx.daemon_store.list_active_runs(h.node_id)
    if task:
        finished = h.ctx.task_store.get_task(task["id"])
        assert finished["status"] == "done"
        assert finished["executionOwner"] == owner
        assert finished["linkedSessionIds"] == [sid]
    if routine:
        definition = h.ctx.task_store.get_task(routine["id"])
        assert definition["isRoutine"] and definition["routineState"] == "active"
        assert not definition.get("executionOwner")
        response = h.client.get(f"/api/v1/tasks/{routine['id']}/runs")
        assert response.status_code == 200, response.text
        rows = response.json()["runs"]
        assert len(rows) == 1
        assert rows[0]["taskId"] == task["id"]
        assert rows[0]["status"] == "done"
        assert rows[0]["latestSessionId"] == sid
        assert rows[0]["triggerKind"] == ("schedule" if entry.endswith("_schedule") else "manual")


@pytest.mark.integration
@pytest.mark.parametrize('standalone', [False, True])
def test_daemon_workflow_cancel_stops_current_runtime_without_successor(workflow_daemon, standalone):
    h = workflow_daemon
    workflow = (h.post('/workflows', {
        **{key: value for key, value in workflow_fields(h).items() if key != 'projectId'},
        'computerId': h.project['computerId'],
    }, 201)['workflow'] if standalone else team(h))
    (h.root / "hold").touch()
    if standalone:
        task = h.post('/tasks', {'title': 'Cancel independent work', 'computerId': h.project['computerId'],
                                 'assignedWorkflowId': workflow['id']}, 201)
        session = h.post(f"/tasks/{task['id']}/runs", {}, 202)['session']
    else:
        session = start(h, workflow)
    sid = session["id"]
    eventually(lambda: any(item["kind"] == "launch" for item in h.traces()))
    assert h.ctx.daemon_store.list_active_runs(h.node_id)
    h.post(f"/threads/{sid}/workflow-decisions", decision(h.session(sid), "cancel"), 200)
    cancelled = h.settled(sid, 1, "cancelled")
    eventually(lambda: not h.ctx.daemon_store.list_active_runs(h.node_id))
    assert cancelled["workflowRuns"][0]["status"] == "cancelled"
    assert len([item for item in h.traces() if item["kind"] == "launch"]) == 1


@pytest.mark.integration
def test_daemon_completes_criteria_only_steps_with_evidence(workflow_daemon):
    h = workflow_daemon
    workflow = team(h)
    steps = [{key: value for key, value in step.items() if key != "expectedOutputs"}
             for step in workflow["workflowSteps"][:2]]
    response = h.client.patch(f"/api/v1/teams/{workflow['id']}", json={"workflowSteps": steps})
    assert response.status_code == 200, response.text
    session = start(h, response.json()["team"])
    completed = h.settled(session["id"], 2)
    results = completed["workflowRuns"][0]["attemptResults"]
    assert [item["status"] for item in results] == ["succeeded", "succeeded"]
    assert all(item["outputs"] == {} and item["evidence"] for item in results)
    launches = [item for item in h.traces() if item["kind"] == "launch"]
    assert all("Required output names:" not in item["brief"] for item in launches)
    assert all("Acceptance criteria:" in item["brief"] for item in launches)
    assert "Emitted eight deterministic replies." in launches[1]["brief"]


@pytest.mark.integration
def test_parallel_task_resumes_after_server_restart_and_joins_both_reports(workflow_daemon):
    h = workflow_daemon
    h.stop_daemon()
    h.profile["parallelWorkflow"] = True
    h.daemon_options["maxConcurrentRuns"] = 2
    h.daemon_options["livenessHeartbeatIntervalMs"] = 400
    (h.root / "profile.json").write_text(json.dumps(h.profile))
    h.start_daemon()
    h.wait_for_daemon()

    second = h.post("/agents", {"displayName": "Second Investigator", "executorKind": "codex",
                               "defaultRole": "researcher", "computerId": h.project["computerId"]}, 201)["agent"]
    project_members = [*h.project["members"], {
        "agentId": second["id"], "role": "implementer", "responsibilities": "Independent investigation",
    }]
    edited = h.client.patch(f"/api/v1/projects/{h.project['id']}", json={
        "expectedVersion": h.project["version"], "members": project_members,
    })
    assert edited.status_code == 200, edited.text
    definition = workflow_fields(h)
    first, other, synthesis, review = definition["workflowSteps"]
    other.update(agentId=second["id"], parallelWithPrevious=True)
    synthesis.update(expectedOutputs=["Synthesis"])
    review.update(agentId=second["id"], requiresApproval=False)
    workflow = h.post("/workflows", definition, 201)["workflow"]
    task = h.post("/tasks", {"title": "Investigate in parallel", "projectId": h.project["id"],
                             "assignedWorkflowId": workflow["id"], "acceptancePolicy": "automatic"}, 201)
    shared = h.root / "workspace" / h.project["workspaceSubpath"]
    shared.mkdir(parents=True, exist_ok=True)
    (shared / "input.txt").write_text("original shared input")
    hold = h.root / "hold"
    hold.touch()
    session = h.post(f"/tasks/{task['id']}/runs", {}, 202)["session"]
    sid = session["id"]

    def launches():
        return [item for item in h.traces() if item["kind"] == "launch" and item["sessionId"] == sid]

    try:
        eventually(lambda: len(launches()) == 2)
        initial = launches()
        assert all(item["source"] == "original shared input" for item in initial)
        assert len({item["workspace"] for item in initial}) == 2
        assert len(h.ctx.daemon_store.list_active_runs(h.node_id)) == 2
        h.stop_server()
        h.restart_server()
    finally:
        hold.unlink()
    completed = wait_for(h, sid, 3, "completed")
    assert len(launches()) == 4
    assert len(completed["workflowRuns"][0]["attemptResults"]) == 4
    assert h.ctx.task_store.get_task(task["id"])["status"] == "done"
    assert (shared / "input.txt").read_text() == "original shared input"
    snapshots = h.root / "state" / "workflow-workspaces"
    eventually(lambda: snapshots.exists() and not list(snapshots.iterdir()))


@pytest.mark.integration
def test_daemon_retries_a_missing_output_without_losing_the_review_loop(workflow_daemon):
    h = workflow_daemon
    _, build, verify, _ = workflow_fields(h)["workflowSteps"]
    verify.update(maxRetries=1, repeatOnChanges={"fromStepId": build["id"], "maxIterations": 2})
    workflow = h.post("/workflows", {
        "name": "Retry then review", "projectId": h.project["id"], "workflowSteps": [build, verify],
    }, 201)["workflow"]
    sid = h.post(f"/workflows/{workflow['id']}/runs", {
        "requestId": str(uuid4()), "taskGoal": "Verify the new candidate",
    }, 201)["id"]
    results = wait_for(h, sid, 1, "completed")["workflowRuns"][-1]["attemptResults"]
    assert [result["loopIteration"] for result in results] == [1, 1, 1, 2, 2]
    assert results[1]["reason"] == "workflow_outputs_required"
    assert results[1]["autoRetry"] == 1
    assert results[2]["outputs"]["reviewVerdict"] == "revise"
    assert results[-1]["outputs"]["reviewVerdict"] == "pass"


@pytest.mark.integration
@pytest.mark.parametrize("output", ["continuation report", "recover decision"])
def test_daemon_continues_an_unfinished_step_with_the_last_note(workflow_daemon, output):
    h = workflow_daemon
    build = workflow_fields(h)["workflowSteps"][1]
    build.update(maxContinuations=1, expectedOutputs=[output])
    workflow = h.post("/workflows", {
        "name": "Continue until verified", "projectId": h.project["id"], "workflowSteps": [build],
    }, 201)["workflow"]
    sid = h.post(f"/workflows/{workflow['id']}/runs", {
        "requestId": str(uuid4()), "taskGoal": "Finish in two attempts",
    }, 201)["id"]
    first, second = wait_for(h, sid, 0, "completed")["workflowRuns"][0]["attemptResults"]
    assert first["autoContinue"] == 1
    assert second["status"] == "succeeded" and second["outputs"][output]
