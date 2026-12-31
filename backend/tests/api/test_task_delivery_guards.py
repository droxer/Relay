"""Admission, reviewed plans and delivery requirements across Task entry points."""

import asyncio
from uuid import uuid4

import pytest

from automation_helpers import WEEKLY_TRIGGERS
from relay.core.ids import now_iso
from relay.persistence.task.reducer import materialize_task_events
from task_setup import mark_task_ready
import test_manager_workflow_proposals as proposals
import test_project_execution_policy as policy
import test_task_automation_daemon_e2e as live

project_context = policy.project_context
task_daemon = live.task_daemon
setup_env = proposals.setup_env
managed_env = proposals.managed_env
plan = proposals.plan


@pytest.mark.parametrize(("kind", "status", "code"), [
    ("automation", 409, "automation_pickup_forbidden"),
    ("workflow", 409, "workflow_task_requires_workflow_start"),
    ("removed", 400, "project_agent_not_member"),
])
def test_invalid_pickup_preserves_assignment_and_history(project_context, kind, status, code):
    app, client, node, project, lead, worker = project_context
    fields = {"assignedAgentId": lead["id"]}
    if kind == "automation":
        fields.update(isRoutine=True, routineState="active", routineTriggers=WEEKLY_TRIGGERS)
    elif kind == "workflow":
        response = client.post("/api/v1/workflows", json={
            "name": "Approval", "projectId": project["id"], "workflowSteps": [{
                "id": "build", "name": "Build", "agentId": lead["id"],
                "instructions": "Implement", "requiresApproval": True,
            }],
        })
        assert response.status_code == 201, response.text
        fields = {"assignedWorkflowId": response.json()["workflow"]["id"]}
    else:
        members = [dict(m, enabled=m["agentId"] != worker["id"]) for m in project["members"]]
        assert client.patch(f"/api/v1/projects/{project['id']}", json={
            "expectedVersion": project["version"], "members": members,
        }).status_code == 200
    created = client.post("/api/v1/tasks", json={"title": "Plan", "projectId": project["id"], **fields})
    assert created.status_code == 201, created.text
    task_id = created.json()["id"]
    before = app.state.task_store.get_task(task_id)
    response = client.post(f"/api/v1/tasks/{task_id}/pickups", json={"agentId": worker["id"]})
    assert (response.status_code, response.json().get("detail")) == (status, code)
    assert app.state.task_store.get_task(task_id) == before
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


@pytest.mark.parametrize("scheduled", [False, True])
def test_workflow_change_after_apply_requires_owner_review(managed_env, plan, scheduled):
    app, client, node, *_ = managed_env
    wf = plan[0]
    url, body = proposals.stage(managed_env, plan)
    first, second = client.post(url, json=body).json()["tasks"]
    path = f"/api/v1/tasks/{second['id']}"
    if scheduled:
        mark_task_ready(client, second)
    changed = client.patch(f"/api/v1/workflows/{wf['id']}", json={
        "workflowSteps": [dict(wf["workflowSteps"][0], requiresApproval=False)],
    })
    assert changed.status_code == 200, changed.text
    version = changed.json()["workflow"]["version"]
    assert client.patch(f"/api/v1/tasks/{first['id']}", json={"status": "done"}).status_code == 200
    app.state.registry.register({
        **node, "sandboxId": node["id"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"],
        "capabilities": [*node["capabilities"], "round-result", "workflow-results", "project-reader-mcp"],
    })
    if scheduled:
        assert asyncio.run(app.state.task_scheduler.tick()).dispatched == 0
    else:
        assert client.post(path + "/runs", json={}).status_code == 202
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []
    task = app.state.task_store.get_task(second["id"])
    assert task["dispatchOutcome"]["code"] == "task_workflow_review_required"
    assert task["status"] == "blocked" and not task["linkedSessionIds"]
    assert materialize_task_events(task["events"])["reviewedWorkflowVersion"] == wf["version"]
    comparison = client.get(path + "/workflow-review").json()
    assert comparison["canConfirm"] and comparison["reviewed"]["workflowSteps"][0]["requiresApproval"]
    current = comparison["current"]
    assert current["version"] == version and not current["workflowSteps"][0]["requiresApproval"]
    review = {"assignedWorkflowId": current["id"], "reviewedWorkflowVersion": current["version"]}
    assert client.patch(path, json=dict(review, reviewedWorkflowVersion=wf["version"])).status_code == 409
    assert client.patch(path, json=dict(review, assignedWorkflowId=str(uuid4()))).status_code == 409
    assert client.patch(path, json=dict(review, reviewedWorkflowVersion=True)).status_code == 400
    assert client.patch(path, json=review).json()["reviewedWorkflowVersion"] == version
    assert client.get(path).json()["status"] == "blocked"
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []
    assert client.post(path + "/runs", json={}).json()["dispatch"]["state"] == "started"
    assert len(app.state.registry.take_commands(node["id"], f"token_{node['id']}")) == 1


def test_replacing_reviewed_workflow_clears_its_version(managed_env, plan):
    app, client, _, _, _, builder = managed_env
    url, body = proposals.stage(managed_env, plan)
    _, task = client.post(url, json=body).json()["tasks"]
    assert task["reviewedWorkflowVersion"] == plan[0]["version"]
    changed = client.patch(f"/api/v1/tasks/{task['id']}", json={"assignedAgentId": builder["id"]})
    assert changed.status_code == 200, changed.text
    current = app.state.task_store.get_task(task["id"])
    assert current["assignedAgentId"] == builder["id"]
    assert "reviewedWorkflowVersion" not in materialize_task_events(current["events"])


@pytest.mark.parametrize("paths", [[], ["../other"], ["a//b"], ["/outside"], ["one", "one"], [3], "file"])
def test_invalid_required_artifacts_refused_before_creation(project_context, paths):
    app, client, _, project, lead, _ = project_context
    created = client.post("/api/v1/tasks", json={
        "title": "Export", "projectId": project["id"], "assignedAgentId": lead["id"],
        "requiredArtifactPaths": paths,
    })
    assert created.status_code == 400
    assert app.state.task_store.list_tasks() == []


@pytest.mark.integration
def test_required_artifact_blocks_acceptance_and_dependent_until_recorded(task_daemon):
    h = task_daemon
    h.fault("omit-completion-report")
    fields = {"projectId": h.project["id"], "assignedAgentId": h.agent["id"]}
    source = h.post("/tasks", dict(fields, title="Export", requiredArtifactPaths=["output/results.csv"]), 201)
    dependent = h.post("/tasks", dict(fields, title="Use export"), 201)
    path = "/api/v1/tasks/" + source["id"]
    assert h.client.put(f"/api/v1/tasks/{dependent['id']}/prerequisites", json={
        "prerequisiteTaskIds": [source["id"]],
    }).status_code == 200
    mark_task_ready(h.client, dependent)
    sid = h.post("/tasks/" + source["id"] + "/runs", {}, 202)["session"]["id"]
    session = h.settled(sid, 1)
    assert h.client.get(path).json()["status"] == "review"
    assert asyncio.run(h.scheduler().tick()).dispatched == 0
    assert h.client.patch(path, json={"status": "done"}).status_code == 409
    assert h.client.post(f"/api/v1/threads/{sid}/decisions", json={"kind": "mark_done"}).status_code == 409
    store = h.ctx.session_store

    def record(relative, run_id):
        store.index_workspace_artifact(sid, {
            "id": str(uuid4()), "createdAt": now_iso(), "agentRunId": run_id, "kind": "workspace_file",
            "workspaceRelativePath": relative, "path": "/workspace/" + relative, "title": "results.csv",
        }, b"data")

    run_id = session["agentRuns"][0]["id"]
    record("other/results.csv", run_id)
    record("output/results.csv", str(uuid4()))
    missing = h.client.get(path + "/review").json()
    assert not missing["canAccept"] and missing["missingArtifactPaths"] == ["output/results.csv"]
    stale = {"status": "done", "reviewRevision": missing["revision"]}
    assert h.client.patch(path, json=stale).status_code == 409
    record("output/results.csv", run_id)
    current = h.client.get(path + "/review").json()
    assert current["canAccept"] and current["missingArtifactPaths"] == []
    assert h.client.patch(path, json=stale).status_code == 409
    assert h.client.patch(path, json={"status": "done", "reviewRevision": current["revision"]}).status_code == 200
    assert asyncio.run(h.scheduler().tick()).dispatched == 1


def test_pickup_rechecks_assignment_after_agent_lookup(project_context, monkeypatch):
    from relay.api.tasks import runs

    app, client, node, project, lead, worker = project_context
    task = client.post("/api/v1/tasks", json={"title": "Reassigned", "projectId": project["id"]}).json()
    path = f"/api/v1/tasks/{task['id']}"
    mark_task_ready(client, task)
    resolve = runs.logical_agent_for_assignment

    def assign_during_lookup(*args, **kwargs):
        changed = client.put(path + "/assignment", json={"agentId": lead["id"]})
        assert changed.status_code == 200
        return resolve(*args, **kwargs)

    monkeypatch.setattr(runs, "logical_agent_for_assignment", assign_during_lookup)
    picked = client.post(path + "/pickups", json={"agentId": worker["id"]})
    assert picked.status_code == 409
    assert client.get(path).json()["assignedAgentId"] == lead["id"]
    assert app.state.registry.take_commands(node["id"], f"token_{node['id']}") == []


def test_personal_pickup_starts_once(project_context):
    app, client, node, project, _, worker = project_context
    task = client.post("/api/v1/tasks", json={"title": "Available", "projectId": project["id"]}).json()
    path = f"/api/v1/tasks/{task['id']}/pickups"
    candidate = {"agentId": worker["id"]}
    assert client.post(path, json=candidate).json()["dispatch"]["state"] == "started"
    assert client.post(path, json=candidate).status_code == 409
    command, = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert command["logicalAgentId"] == worker["id"]


def test_artifact_requirement_cannot_be_silently_downgraded(project_context):
    app, client, _, project, lead, _ = project_context
    fields = {"title": "Deliver", "projectId": project["id"], "assignedAgentId": lead["id"],
              "requiredArtifactPaths": ["output/result.csv", "artifacts/summary.md"]}
    automatic = {"acceptancePolicy": "automatic"}
    routine = {"isRoutine": True, "routineState": "active", "routineTriggers": WEEKLY_TRIGGERS}
    for extra in (automatic, routine):
        assert client.post("/api/v1/tasks", json={**fields, **extra}).status_code == 409
    task = client.post("/api/v1/tasks", json=fields).json()
    assert task["acceptancePolicy"] == "human"
    path = f"/api/v1/tasks/{task['id']}"
    for extra in (automatic, routine, {"requiredArtifactPaths": []}, {"status": "done"}):
        assert client.patch(path, json=extra).status_code == 409
    saved = app.state.task_store.get_task(task["id"])
    assert materialize_task_events(saved["events"])["requiredArtifactPaths"] == fields["requiredArtifactPaths"]
    assert client.get(path + "/review").json()["missingArtifactPaths"] == fields["requiredArtifactPaths"]


def test_required_artifacts_are_bound_to_latest_successful_attempt():
    from relay.tasks.review import build_review_brief

    task = {"id": "task", "title": "Deliver", "status": "review", "reviewRoundId": "current",
            "requiredArtifactPaths": ["output/result.csv"]}
    thread = {
        "id": "thread", "collaborationRounds": [{
            "roundId": "current", "workScope": {"kind": "task", "taskId": "task"},
            "assignments": [{"assignmentId": "build"}],
        }],
        "agentRuns": [
            {"id": "first", "assignmentId": "build", "status": "completed", "exitCode": 0},
            {"id": "second", "assignmentId": "build", "status": "failed", "exitCode": 1},
        ],
        "artifacts": [
            {"kind": "workspace_file", "agentRunId": key, "workspaceRelativePath": "output/result.csv", "id": key}
            for key in ("first", "second")
        ],
    }
    assert not build_review_brief(task, thread)["canAccept"]
    thread["agentRuns"][1].update(status="completed", exitCode=0)
    thread["artifacts"].pop()
    assert not build_review_brief(task, thread)["canAccept"]


@pytest.mark.integration
def test_explicit_changes_bind_only_the_reviewed_delivery_to_the_next_round(task_daemon):
    h = task_daemon
    agent = h.agent["id"]
    task = h.post("/tasks", {
        "title": "Export", "projectId": h.project["id"], "assignedAgentId": agent,
        "requiredArtifactPaths": ["output/results.csv"],
    }, 201)
    path = "/tasks/" + task["id"]
    sid = h.post(path + "/runs", {}, 202)["session"]["id"]
    h.settled(sid, 1)
    review = "/api/v1" + path + "/review"
    original = h.client.get(review).json()
    endpoint = f"/api/v1/threads/{sid}/messages"
    message = {"text": "Fix the export", "addressAgentIds": [agent], "intent": "accomplish",
               "reviewRevision": original["revision"], "userMessageId": "evt_" + str(uuid4())}
    assert h.client.post(endpoint, json=dict(message, reviewRevision="b" * 64)).status_code == 409
    assert h.client.post(endpoint, json=dict(message, intent="discuss")).status_code == 400
    assert h.client.post(endpoint, json=dict(message, reviewRevision="bad")).status_code == 400
    assert h.client.post(endpoint, json=dict(message, addressAgentIds=[])).status_code == 409
    assert original["reworkAgentId"] == agent
    assert h.client.post(endpoint, json=message).status_code == 202
    session = h.settled(sid, 2)
    assert session["collaborationRounds"][-1]["workScope"] == {"kind": "task", "taskId": task["id"]}
    fresh = h.client.get(review).json()
    assert fresh["roundId"] != original["roundId"]
    assert fresh["reports"][0]["runId"] == session["agentRuns"][-1]["id"]
    assert h.client.post(endpoint, json=message).status_code == 202
    assert h.client.post(endpoint, json=dict(message, userMessageId="evt_" + str(uuid4()))).status_code == 409
    h.follow_up(sid, "Explain the format")
    session = h.settled(sid, 3)
    assert session["collaborationRounds"][-1]["workScope"] == {"kind": "thread"}
    assert h.client.get(review).json()["roundId"] == fresh["roundId"]
