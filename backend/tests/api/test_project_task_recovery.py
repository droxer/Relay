"""Project recovery follows failures, including work the owner started directly."""
import asyncio

import pytest

from relay.api.chat.report_worker import ReportWorker
from relay.persistence.events import relay_task_event
from relay.persistence.session.reducer import materialize_events
from relay.persistence.tables.reports import reports
from relay.tasks.dispatch_failure import record_dispatch_failure
from test_parallel_workflows import configure
import test_task_supervision as supervision
from test_task_workflows import start_task, take, task_workflow
from test_team_workflows import workflow_world
from test_workflow_progression import finish

setup_env = supervision.setup_env


def bot(client, project, **settings):
    response = client.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": project["version"],
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
        **settings,
    })
    assert response.status_code == 200, response.text
    return response.json()["project"]


def activity(ctx, task):
    return [item for item in ctx.task_store.get_task(task["id"])["activity"] if item.get("recoveryAction")]


def tick(ctx):
    asyncio.run(ReportWorker(ctx).tick())


def test_recovery_preference(setup_env):
    _, client, _, project, *_ = setup_env
    project = bot(client, project)
    assert project["taskRecoveryMode"] == "assisted"
    url = f"/api/v1/projects/{project['id']}/manager"
    for bad in ("always", True, [], None):
        assert client.put(url, json={"expectedVersion": project["version"], "taskRecoveryMode": bad,
            "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}}).status_code == 400
    project = bot(client, project, taskRecoveryMode="autonomous")
    assert bot(client, project)["taskRecoveryMode"] == "autonomous"
    current = client.get(url).json()["project"]
    deleted = client.put(url, json={"expectedVersion": current["version"], "agent": None}).json()["project"]
    assert bot(client, deleted)["taskRecoveryMode"] == "assisted"


@pytest.mark.parametrize("mode", ["notify", "assisted", "autonomous"])
def test_owner_task_recovery_and_private_updates(setup_env, mode):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskUpdatesEnabled=True, taskRecoveryMode=mode)
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"], "ownerUserId": project["ownerUserId"]})
    child = ctx.task_store.create_task({"title": "Ship", "projectId": project["id"], "ownerUserId": project["ownerUserId"]})
    assert client.put(f"/api/v1/tasks/{child['id']}/prerequisites", json={"prerequisiteTaskIds": [task["id"]]}).is_success
    ctx.task_store.append_event(task["id"], relay_task_event("task.status", task["id"], {
        "status": "blocked", "attention": {"source": "execution", "code": "execution_failed"},
    }))
    tick(ctx)
    tick(ctx)
    assert ctx.task_store.get_task_record(task["id"])["status"] == "blocked"
    [report] = supervision.rows(ctx, reports)
    assert report["body"]
    if mode == "notify":
        assert activity(ctx, task) == []
    else:
        [item] = activity(ctx, task)
        assert item["botAgentId"] == project["botAgentId"]
        assert item["recoveryAction"] == "suggest"
        assert f"#{child['number']}" in item["message"] and "retry" in report["body"].lower()


@pytest.mark.parametrize("change", ["none", "cancel", "downgrade", "delete", "edit"])
def test_dispatch_recovery_is_fenced_and_bounded(setup_env, change):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskRecoveryMode="autonomous")
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"],
        "ownerUserId": project["ownerUserId"], "status": "assigned"})
    def reject():
        record_dispatch_failure(ctx.task_store, task, code="agent_offline", message="Offline")
    reject()
    if change == "cancel":
        ctx.task_store.update_task(task["id"], {"status": "cancelled"})
    elif change == "downgrade":
        bot(client, project, taskRecoveryMode="notify")
    elif change == "edit":
        ctx.task_store.update_task(task["id"], {"title": "Changed"})
    elif change == "delete":
        assert client.put(f"/api/v1/projects/{project['id']}/manager", json={
            "expectedVersion": project["version"], "agent": None}).is_success
    tick(ctx)
    current = ctx.task_store.get_task_record(task["id"])
    if change != "none":
        assert current["status"] in ("cancelled", "blocked")
        assert not activity(ctx, task)
        return
    assert current["status"] == "assigned"
    assert current["dispatchOutcome"]["state"] == "queued"
    reject()
    tick(ctx)
    assert ctx.task_store.get_task_record(task["id"])["status"] == "blocked"
    assert [a["recoveryAction"] for a in activity(ctx, task)] == ["retry", "suggest"]
    assert all(not row["body"] for row in supervision.rows(ctx, reports))


@pytest.mark.parametrize("isolated", [False, True])
def test_workflow_retries_only_isolated_step_once(monkeypatch, isolated):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        if isolated:
            node = configure(app, node, payload)
        project = bot(client, project, taskRecoveryMode="autonomous")
        task, _ = task_workflow(client, project, payload)
        session = start_task(client, task)
        commands = take(ctx.registry, node)
        if isolated:
            finish(ctx.registry, node, commands[1], {"Design": "preserve me"})
        finish(ctx.registry, node, commands[0], {})
        tick(ctx)
        retries = take(ctx.registry, node)
        if isolated:
            [retry] = retries
            assert retry["workflowIsolation"] == commands[0]["workflowIsolation"]
            assert retry["assignmentId"] != commands[0]["assignmentId"]
            finish(ctx.registry, node, retry, {})
            tick(ctx)
            assert not take(ctx.registry, node)
            saved = ctx.session_store.get_session(session["id"])
            run = saved["workflowRuns"][-1]
            assert run["parallelSteps"]["second"] == "succeeded"
            assert run["recoveryDecisions"][0]["actorBotId"] == project["botAgentId"]
            assert materialize_events(saved["events"])["workflowRuns"] == saved["workflowRuns"]
        else:
            assert not retries
        assert ctx.task_store.get_task_record(task["id"])["status"] == "blocked"
        actions = activity(ctx, task)
        assert [item["recoveryAction"] for item in actions] == (["retry", "suggest"] if isolated else ["suggest"])
        assert "output" in actions[-1]["message"].lower()
