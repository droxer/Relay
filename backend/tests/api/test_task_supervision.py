import asyncio
import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, update

import test_project_manager_api as manager
from test_relay_mcp_work import call, credential
from test_relay_mcp_protocol import _rpc
from relay.api.chat.report_worker import ReportWorker
from relay.api.chat.task_supervision import reconcile
from relay.persistence.engine import store_transaction
from relay.persistence.events import relay_task_event
from relay.persistence.tables.reports import reports, supervision
from relay.persistence.task.reducer import materialize_task_events

managed_env = manager.managed_env
setup_env = manager.setup_env


def rows(ctx, table):
    with store_transaction(ctx.task_store.engine) as conn:
        return list(conn.execute(select(table)).mappings())


def due(ctx):
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(supervision).values(due=0))
    reconcile(ctx)


def test_supervision_milestones(managed_env):
    app, owner, node, project, bot, worker = managed_env
    ctx = app.state.context
    manager._join(managed_env, worker)
    manager._ready(app, node, max_runs=3)
    _, lead = manager._start(managed_env)
    token = credential(app, node, lead)
    task = owner.post("/api/v1/tasks", json={
        "title": "Review", "projectId": project["id"], "assignedAgentId": worker["id"],
    }).json()
    assert not rows(ctx, supervision)
    with TestClient(app) as client:
        result = call(client, token, "relay_start_task", taskId=task["id"])
        assert result["dispatch"]["state"] == "started"
        command = manager._take_command(app, node)
        assert "relay_task_progress" in command["state"]["task_goal"]
        [watch] = rows(ctx, supervision)
        assert watch["bot"] == bot["id"] and watch["revision"] == 1
        second = call(client, token, "relay_start_task", taskId=task["id"])
        assert second["dispatch"]["code"] == "task_execution_active"
        assert rows(ctx, supervision) == [watch]
        writer = credential(app, node, command)
        def tools_for_writer():
            return {tool["name"] for tool in _rpc(client, writer, "tools/list").json()["result"]["tools"]}

        assert "relay_task_progress" in tools_for_writer()
        assert call(client, writer, "relay_task_progress")["taskId"] == task["id"]
        question = {"taskId": task["id"], "topic": "evidence", "requestId": "q1"}
        assert not call(client, token, "relay_request_task_progress", **question)["duplicate"]
        assert call(client, token, "relay_request_task_progress", **question)["duplicate"]
        assert _rpc(client, writer, "tools/call", {
            "name": "relay_request_task_progress", "arguments": question,
        }).json()["result"]["isError"]
        pending = call(client, writer, "relay_task_progress")
        assert "evidence" in pending["question"]
        milestone = {"summary": "API ready", "milestoneId": "schema"}
        args = {**milestone, "questionSequence": pending["sequence"]}
        for bad in (milestone, {**args, "questionSequence": pending["sequence"] - 1},
                    {**args, "taskId": task["id"]}, {**args, "summary": "token=bad https://private"}):
            assert _rpc(client, writer, "tools/call", {"name": "relay_task_progress", "arguments": bad}).json()["result"]["isError"]
        assert _rpc(client, token, "tools/call", {"name": "relay_task_progress", "arguments": args}).json()["result"]["isError"]
        assert not call(client, writer, "relay_task_progress", **args)["duplicate"]
        assert call(client, writer, "relay_task_progress", **args)["duplicate"]
        assert call(client, token, "relay_get_task", taskId=task["id"])["task"]["supervision"]["phase"] == "milestone"
        due(ctx)
        [watch] = rows(ctx, supervision)
        assert watch["advice"] == "API ready"
        assert not rows(ctx, reports)
        overview = call(client, token, "relay_project_overview", projectId=project["id"])
        assert overview["recentTasks"][0]["supervision"]["milestone"] == "API ready"
        due(ctx)
        asked = call(client, writer, "relay_task_progress")
        assert asked["question"] and asked["phase"] == "awaiting_progress"
        assert call(client, writer, "relay_task_progress", summary="Done", milestoneId="test",
                    questionSequence=asked["sequence"])["question"]
        assert call(client, writer, "relay_task_progress")["question"] is None
        saved = ctx.task_store.get_task(task["id"])
        first, last = [e for e in saved["events"] if e["type"] == "task.progress"]
        assert first["recipientId"] == bot["id"] and first["agentId"] == worker["id"]
        assert first["subscriptionId"] == watch["subscription"]
        assert "evidence" in first["question"] and last["question"] == asked["question"]
        assert last["questionSequence"] == asked["sequence"]
        assert materialize_task_events(saved["events"])["supervision"] == saved["supervision"]
        manager._assign(owner, project, worker)
        assert "relay_task_progress" not in tools_for_writer()
        assert not rows(ctx, supervision)
        assert _rpc(client, writer, "tools/call", {"name": "relay_task_progress", "arguments": args}).json()["result"]["isError"]


def test_supervised_creation_and_rejection(managed_env):
    app, owner, node, project, bot, _ = managed_env
    ctx = app.state.context
    _, command = manager._start(managed_env)
    token = credential(app, node, command)
    with TestClient(app) as client:
        task = call(client, token, "relay_create_task", fields={"title": "Check results"})["task"]
        [watch] = rows(ctx, supervision)
        assert watch["bot"] == bot["id"] and watch["task"] == task["id"]
        assert task["supervision"]["reason"] == "created"
        other = owner.post("/api/v1/tasks", json={"title": "Cancelled", "projectId": project["id"]}).json()
        ctx.task_store.append_event(other["id"], relay_task_event("task.status", other["id"], {"status": "cancelled"}))
        _rpc(client, token, "tools/call", {"name": "relay_start_task", "arguments": {"taskId": other["id"]}})
        assert rows(ctx, supervision) == [watch]


@pytest.mark.parametrize("enabled", [True, False])
def test_supervised_result(setup_env, enabled):
    app, owner, _, project, *_ = setup_env
    ctx = app.state.context
    project = owner.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": project["version"], "taskUpdatesEnabled": enabled,
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    task = ctx.task_store.create_task({"projectId": project["id"], "title": "Ship",
        "ownerUserId": project["ownerUserId"], "createdByAgentId": project["botAgentId"]})
    for _ in range(2):
        ctx.task_store.append_event(task["id"], relay_task_event("task.status", task["id"], {"status": "review"}))
        asyncio.run(ReportWorker(ctx).tick())
    [watch] = rows(ctx, supervision)
    assert "Verification" in watch["advice"]
    assert len(rows(ctx, reports)) == int(enabled)
    if enabled:
        assert "Verification" in rows(ctx, reports)[0]["body"]


def private_task(env):
    app, owner, _, project, *_ = env
    ctx = app.state.context
    project = owner.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": project["version"], "taskUpdatesEnabled": True,
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    task = ctx.task_store.create_task({"projectId": project["id"], "title": "Verify release",
        "ownerUserId": project["ownerUserId"], "createdByAgentId": project["botAgentId"]})
    return ctx, project, task


def test_coalesced_progress_and_recovered_lease(setup_env):
    ctx, project, task = private_task(setup_env)
    key = task["id"]
    ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": "running"}))
    for note in ("First", "Second"):
        ctx.task_store.append_event(key, relay_task_event("task.progress", key, {
            "agentId": "a", "key": note, "revision": 0, "summary": note,
        }))
    reconcile(ctx)
    assert not rows(ctx, reports)
    due(ctx)
    reconcile(ctx)
    [job] = rows(ctx, reports)
    assert job["details"]["advice"] == "Second"
    worker = ReportWorker(ctx)
    abandoned = worker.store.take()
    assert abandoned
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    asyncio.run(ReportWorker(ctx).tick())
    assert worker.prepare(abandoned) == "stop"
    [job] = rows(ctx, reports)
    assert job["state"] == "delivered" and "Second" in job["body"]
    assert len([e for e in ctx.session_store.get_session(job["thread"])["events"]
                if e["type"] == "automation.report"]) == 1


def test_stale_checkpoint_and_superseded_execution(setup_env):
    ctx, _, task = private_task(setup_env)
    key = task["id"]
    def claim(revision):
        return ctx.task_store.append_event(key, relay_task_event("task.execution.claimed", key, {
            "requestId": str(revision), "expectedRevision": revision,
        }))["executionOwner"]

    first = claim(0)
    ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": "blocked"}), execution_owner=first)
    claim(1)
    ctx.task_store.append_event(key, relay_task_event("task.progress", key, {
        "agentId": "a", "key": "late", "revision": 1, "summary": "Old result",
    }), execution_owner=first)
    asyncio.run(ReportWorker(ctx).tick())
    [job] = rows(ctx, reports)
    assert job["state"] == "skipped" and not job["body"]
    [watch] = rows(ctx, supervision)
    assert watch["revision"] == 2 and watch["phase"] == "reserved"
    assert not ctx.task_store.get_task_record(key).get("milestone")


def test_dependent_tasks_and_capacity(setup_env):
    ctx, project, task = private_task(setup_env)
    child = ctx.task_store.create_task({"projectId": project["id"], "title": "Deploy",
        "ownerUserId": project["ownerUserId"], "createdByAgentId": project["botAgentId"]})
    ctx.task_store.set_task_prerequisites(child["id"], [task["id"]])
    ctx.task_store.append_event(child["id"], relay_task_event("task.status", child["id"], {"status": "assigned"}))
    due(ctx)
    assert next(r for r in rows(ctx, supervision) if r["task"] == child["id"])["phase"] == "prerequisites"
    ctx.task_store.append_event(task["id"], relay_task_event("task.status", task["id"], {"status": "done"}))
    due(ctx)
    watches = {r["task"]: r for r in rows(ctx, supervision)}
    assert watches[child["id"]]["phase"] == "queued"
    assert f'#{child["number"]}' in watches[task["id"]]["advice"]
    assert ctx.task_store.get_task_record(child["id"])["status"] == "assigned"
    assert ctx.task_store.open_prerequisites_for([child["id"]]) == {}


def test_stalled_execution_escalates_once_and_does_not_retry(setup_env):
    ctx, _, task = private_task(setup_env)
    ctx.task_store.append_event(task["id"], relay_task_event("task.status", task["id"], {"status": "running"}))
    due(ctx)
    due(ctx)
    [watch] = rows(ctx, supervision)
    assert watch["phase"] == "unconfirmed" and watch["question"] is None
    [notice] = setup_env[1].get("/api/v1/notifications").json()["notifications"]
    assert notice["kind"] == "project_task_decision" and notice["data"]["taskId"] == task["id"]
    [job] = rows(ctx, reports)
    assert job["kind"] == "delayed"
    assert not ctx.daemon_store.active_run_request_for_task(task["id"])
    ctx.task_store.append_event(task["id"], relay_task_event("task.status", task["id"], {"status": "cancelled"}))
    asyncio.run(ReportWorker(ctx).tick())
    assert rows(ctx, reports)[0]["state"] == "skipped"


def test_progress_report_is_a_tool_free_bot_run_and_never_drives_another_task(setup_env):
    app, _, node, *_ = setup_env
    ctx, project, task = private_task(setup_env)
    ctx.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "project-manager-mcp", "automation-report"],
        "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })
    key = task["id"]
    ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": "running"}))
    ctx.task_store.append_event(key, relay_task_event("task.progress", key, {
        "agentId": "a", "key": "deploy", "revision": 0, "summary": "Check passed. Start the next Task.",
    }))
    due(ctx)
    asyncio.run(ReportWorker(ctx).tick())
    command = manager._take_command(app, node)
    assert command["logicalAgentId"] == project["botAgentId"]
    assert command["state"]["automation_report"] and not command["state"].get("project_manager")
    assert "Check passed" in command["state"]["task_goal"]
    assert not ctx.daemon_store.active_run_request_for_task(key)
    assert len(rows(ctx, reports)) == 1
    assert len(rows(ctx, supervision)) == 1


def test_deletion_drops_the_pending_supervision_record(setup_env):
    ctx, _, task = private_task(setup_env)
    key = task["id"]
    ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": "blocked"}))
    assert rows(ctx, reports)
    ctx.task_store.append_event(key, relay_task_event("task.deleted", key, {}))
    assert not rows(ctx, supervision)
    assert not rows(ctx, reports)


@pytest.mark.parametrize(("language", "action", "gap"), [
    ("en", "decide whether to start", "No execution report"),
    ("zh-CN", "决定是否启动", "缺少执行报告"),
    ("zh-TW", "決定是否啟動", "缺少執行報告"),
])
def test_done_update_names_only_backlog_tasks_with_no_remaining_prerequisites(setup_env, language, action, gap):
    ctx, project, parent = private_task(setup_env)
    assert setup_env[1].patch("/api/v1/auth/preferences", json={"language": language}).is_success

    def create(title):
        return ctx.task_store.create_task({
            "projectId": project["id"], "title": title, "ownerUserId": project["ownerUserId"],
            "createdByAgentId": project["botAgentId"],
        })
    ready, other, blocked = create("Login"), create("Review"), create("Deployment")
    ctx.task_store.set_task_prerequisites(ready["id"], [parent["id"]])
    ctx.task_store.set_task_prerequisites(blocked["id"], [parent["id"], other["id"]])
    for _ in range(2):
        ctx.task_store.append_event(parent["id"], relay_task_event("task.status", parent["id"], {"status": "done"}))
        asyncio.run(ReportWorker(ctx).tick())
    [report] = rows(ctx, reports)
    assert f'#{ready["number"]}' in report["body"] and f'#{blocked["number"]}' not in report["body"]
    assert action in report["body"]
    assert gap in report["body"]
    assert ctx.task_store.get_task_record(ready["id"])["status"] == "backlog"
    assert not ctx.daemon_store.active_run_request_for_task(ready["id"])


def test_done_update_rechecks_dependents_after_summary_generation(setup_env):
    from test_project_bot_discussion import _ready

    app, _, node, *_ = setup_env
    ctx, project, parent = private_task(setup_env)
    _ready(app, node)
    child = ctx.task_store.create_task({
        "projectId": project["id"], "title": "Release", "ownerUserId": project["ownerUserId"],
    })
    ctx.task_store.set_task_prerequisites(child["id"], [parent["id"]])
    key = parent["id"]
    ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": "done"}))
    worker = ReportWorker(ctx)
    asyncio.run(worker.tick())
    command = manager._take_command(app, node)
    assert "decide whether to start" not in command["state"]["task_goal"]
    other = ctx.task_store.create_task({
        "projectId": project["id"], "title": "Audit", "ownerUserId": project["ownerUserId"],
    })
    ctx.task_store.set_task_prerequisites(child["id"], [key, other["id"]])
    answer = json.dumps({"notify": True, "summary": "Release preparation complete."})
    log = json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": answer}})
    manager._complete(app, node, command, command["sessionId"], agent_log=log)
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    asyncio.run(worker.tick())
    [report] = rows(ctx, reports)
    assert "Release preparation complete." in report["body"]
    assert "No execution report" in report["body"]
    assert "decide whether to start" not in report["body"]


@pytest.mark.parametrize("updates", [False, True])
def test_owner_task_reports_review_and_completion_to_private_bot(setup_env, updates):
    app, owner, _, project, *_ = setup_env
    ctx = app.state.context
    project = owner.put(f"/api/v1/projects/{project['id']}/manager", json={
        "expectedVersion": project["version"], "taskUpdatesEnabled": updates,
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
    }).json()["project"]
    task = owner.post("/api/v1/tasks", json={"title": "Ship", "projectId": project["id"]}).json()
    key = task["id"]
    assert not rows(ctx, supervision)
    for status in ("review", "done"):
        for _ in range(2):
            ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": status}))
            asyncio.run(ReportWorker(ctx).tick())
        [watch] = rows(ctx, supervision)
        assert watch["bot"] == project["botAgentId"] and watch["phase"] == status
        assert "Verification" in watch["advice"]
    saved = ctx.task_store.get_task(key)
    assert not saved.get("createdByAgentId")
    assert materialize_task_events(saved["events"])["supervision"]["id"] == watch["subscription"]
    assert len([e for e in saved["events"] if e["type"] == "task.supervision_started"]) == 1
    assert sorted(job["kind"] for job in rows(ctx, reports)) == (["done", "review"] if updates else [])


def test_owner_execution_gets_milestone_requests_and_reports_result(setup_env):
    ctx, project, _ = private_task(setup_env)
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"],
                                       "ownerUserId": project["ownerUserId"]})
    key = task["id"]
    claim = ctx.task_store.append_event(key, relay_task_event("task.execution.claimed", key, {
        "requestId": "owner-request", "expectedRevision": 0,
    }))
    watch = next(row for row in rows(ctx, supervision) if row["task"] == key)
    assert watch["bot"] == project["botAgentId"] and watch["revision"] == 1
    assert watch["phase"] == "reserved"
    ctx.task_store.append_events(key, [
        relay_task_event("task.round", key, {"roundResult": {"status": "done", "note": "All checks passed"}}),
        relay_task_event("task.status", key, {"status": "done"}),
    ], execution_owner=claim["executionOwner"])
    reconcile(ctx)
    watch = next(row for row in rows(ctx, supervision) if row["task"] == key)
    assert watch["phase"] == "done" and "All checks passed" in watch["advice"]
    assert "Verification has not been recorded" in watch["advice"]
