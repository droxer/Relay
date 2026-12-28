import asyncio
from dataclasses import replace
import json

from cryptography.fernet import Fernet
import pytest
from sqlalchemy import update

import test_project_manager_api as manager
from relay.api.chat.report_worker import ReportWorker
from relay.persistence.engine import store_transaction
from relay.persistence.events import relay_task_event
from relay.persistence.reporting.history import reply_context
from relay.persistence.tables.reports import reports, deliveries

setup_env = manager.setup_env


@pytest.fixture(autouse=True)
def channels(monkeypatch):
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", Fernet.generate_key().decode())


def setup(env, *, telegram=False, mode="always"):
    app, client, node, project, *_ = env
    manager._ready(app, node)
    ctx = app.state.context
    attrs = {}
    if telegram:
        store = ctx.chat_store
        channel = store.create_integration({
            "provider": "telegram", "config": {"delivery": "relay", "publicBaseUrl": "https://relay.test"},
            "secrets": {"botToken": "test"},
        }, owner_user_id=project["ownerUserId"])["id"]
        data = {"integrationId": channel, "provider": "telegram", "externalUserId": "42", "conversationId": "42"}
        code = store.channel_link_code(data, store.connection_settings(channel))
        store.link_channel_account(channel, "telegram", code, project["ownerUserId"])
        store.check_integration(channel, provider_health=(True, "ok"))
        store.activate_integration(channel)
        attrs["telegramIntegrationId"] = channel
    result = client.put(f"/api/v1/projects/{project['id']}/manager", json={
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
        "expectedVersion": project["version"], **attrs,
    })
    assert result.status_code == 200, result.text
    response = client.post("/api/v1/tasks", json={
        "title": "Morning digest", "projectId": project["id"], "isRoutine": True, "routineTriggers": [],
        "routineReporting": {"enabled": True, "notifyChannels": telegram, "mode": mode},
    })
    assert response.status_code in (200, 201), response.text
    task = response.json()
    assert task["routineReporting"]["mode"] == mode
    assert client.get(f"/api/v1/projects/{project['id']}/manager/reports").json()["count"] == int(telegram)
    return ctx, task["id"], result.json()["project"]


def finish(ctx, routine, status="done"):
    run = ctx.task_store.create_triggered_occurrence(
        routine, run_date="2026-12-19", trigger_kind="manual", depth=0, context="", allow_paused=True,
    )
    key = run["id"]
    ctx.task_store.append_event(key, relay_task_event("task.status", key, {"status": status}))
    return key


def drain(ctx):
    asyncio.run(ReportWorker(ctx).tick())


def test_relay_report_and_review_dedup(setup_env):
    ctx, key, project = setup(setup_env)
    client = setup_env[1]
    run = finish(ctx, key, "review")
    drain(ctx)
    ctx.task_store.append_event(run, relay_task_event("task.status", run, {"status": "done"}))
    drain(ctx)
    [row] = client.get(f"/api/v1/tasks/{key}/runs").json()["runs"]
    [entry] = row["reports"]
    assert entry["kind"] == "review" and entry["state"] == "delivered"
    thread = ctx.session_store.get_session(entry["threadId"])
    assert thread["events"][-1]["type"] == "automation.report"
    assert run in entry["text"] and project["id"] in entry["text"]
    result = client.patch(f"/api/v1/tasks/{key}", json={"routineReporting": {"enabled": False}})
    assert result.status_code == 200, result.text
    finish(ctx, key)
    drain(ctx)
    assert len(client.get(f"/api/v1/tasks/{key}/automation/reports").json()["reports"]) == 1


def test_generate_without_management_tools(setup_env):
    ctx, key, project = setup(setup_env)
    app, client, node, *_ = setup_env
    ctx.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "project-manager-mcp", "automation-report"],
        "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })
    finish(ctx, key)
    drain(ctx)
    command = manager._take_command(app, node)
    assert command["state"]["automation_report"]
    assert "project_manager" not in command["state"] and "project_reader" not in command["state"]
    answer = json.dumps({"notify": True, "summary": "Three issues found"})
    log = json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": answer}})
    manager._complete(app, node, command, command["sessionId"], agent_log=log)
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    drain(ctx)
    [entry] = client.get(f"/api/v1/tasks/{key}/automation/reports").json()["reports"]
    assert "Three issues found" in entry["text"], entry


@pytest.mark.parametrize("missing", ["flag", "key"])
def test_worker_without_channels_preserves_owner_retry(setup_env, monkeypatch, missing):
    ctx, key, _ = setup(setup_env, telegram=True)
    calls = []

    async def send(*args):
        calls.append(args)
        return "delivered", "123"

    monkeypatch.setattr("relay.api.chat.report_worker.send", send)
    finish(ctx, key)
    if missing == "flag":
        drain(replace(ctx, settings=replace(ctx.settings, channels_enabled=False)))
    else:
        with monkeypatch.context() as worker:
            worker.setattr(ctx.chat_store, "_secret_cipher", None)
            drain(ctx)
    assert not calls
    client = setup_env[1]
    url = f"/api/v1/tasks/{key}/automation/reports"
    [row] = client.get(url).json()["reports"]
    assert row["channels"][0]["state"] == "failed"
    assert client.post(f"{url}/{row['id']}/telegram/retry").status_code == 202
    drain(ctx)
    assert len(calls) == 1


def test_channel_delivery_retry_and_reply(setup_env, monkeypatch):
    ctx, key, project = setup(setup_env, telegram=True)
    calls = []

    async def send(settings, target, body, report):
        calls.append(target)
        return ("retrying", None) if len(calls) == 1 else ("delivered", "123")

    monkeypatch.setattr("relay.api.chat.report_worker.send", send)
    run = finish(ctx, key)
    drain(ctx)
    assert len(calls) == 1
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
        conn.execute(update(deliveries).values(due=0))
    drain(ctx)
    drain(ctx)
    assert len(calls) == 2
    with store_transaction(ctx.task_store.engine) as conn:
        row = conn.execute(deliveries.select()).mappings().one()
    assert row["state"] == "delivered"
    assert run in reply_context(ctx, project, {**calls[0], "replyTo": "123"}, row["thread"])
    assert not reply_context(ctx, project, {**calls[0], "replyTo": "123", "conversationId": "7"}, row["thread"])


@pytest.mark.parametrize("reject_generation", [False, True])
def test_incidents_suppress_duplicate_flare_and_report_recovery(setup_env, monkeypatch, reject_generation):
    if reject_generation:
        async def reject(*args, **kwargs):
            raise ValueError("generation unavailable")

        monkeypatch.setattr(ReportWorker, "supported", lambda *_: True)
        monkeypatch.setattr("relay.api.chat.report_worker.CollaborationConductor.submit", reject)

    ctx, key, _ = setup(setup_env, mode="relevant")
    client = setup_env[1]
    for severity, state in [("high", "open"), ("high", "open"), ("critical", "open"), ("info", "recovered")]:
        run = ctx.task_store.create_triggered_occurrence(
            key, run_date="2026-12-19", trigger_kind="manual", depth=0, context="", allow_paused=True,
        )
        note = json.dumps({"notify": True, "incidentKey": "latency", "severity": severity, "incidentState": state})
        ctx.task_store.append_events(run["id"], [
            relay_task_event("task.round", run["id"], {"roundResult": {"note": note}}),
            relay_task_event("task.status", run["id"], {"status": "done"}),
        ])
        drain(ctx)
    entries = client.get(f"/api/v1/tasks/{key}/automation/reports").json()["reports"]
    assert [r["state"] for r in entries] == ["delivered", "delivered", "skipped", "delivered"]
    assert "Recovered" in entries[0]["text"]


def test_master_switch_and_new_binding_cannot_receive_an_old_report(setup_env, monkeypatch):
    ctx, key, project = setup(setup_env, telegram=True)
    client = setup_env[1]
    calls = []

    async def send(*args):
        calls.append(args)
        return "delivered", "321"

    monkeypatch.setattr("relay.api.chat.report_worker.send", send)
    finish(ctx, key)
    channel = project["telegramIntegrationId"]
    url = f"/api/v1/chat-integrations/{channel}/project-bot"
    for target in [None, project["id"]]:
        assert client.put(url, json={"projectId": target}).status_code == 200
    drain(ctx)
    assert not calls
    current = ctx.project_store.get_project(project["id"])
    ctx.project_store.update_project(project["id"], {"automationReportsEnabled": False}, expected_version=current["version"])
    finish(ctx, key)
    drain(ctx)
    assert not calls
    assert len(client.get(f"/api/v1/tasks/{key}/automation/reports").json()["reports"]) == 1


def test_uncertain_delivery_requires_owner_retry(setup_env, monkeypatch):
    ctx, key, _ = setup(setup_env, telegram=True)
    client = setup_env[1]
    calls = []

    async def send(*args):
        calls.append(args)
        return ("uncertain", None) if len(calls) == 1 else ("delivered", "123")

    monkeypatch.setattr("relay.api.chat.report_worker.send", send)
    finish(ctx, key)
    drain(ctx)
    drain(ctx)
    assert len(calls) == 1
    url = f"/api/v1/tasks/{key}/automation/reports"
    [row] = client.get(url).json()["reports"]
    assert row["channels"][0]["state"] == "uncertain"
    resend = f"{url}/{row['id']}/telegram/retry"
    assert client.post(resend).status_code == 202
    drain(ctx)
    assert len(calls) == 2
    assert client.post(resend).status_code == 409


def test_exception_mode_and_invalid_settings(setup_env):
    ctx, key, project = setup(setup_env, mode="exceptions")
    client = setup_env[1]
    url = f"/api/v1/tasks/{key}"
    for settings in (None, {"enabled": "true"}, {"enabled": True, "mode": "unknown"},
                     {"enabled": True, "chatId": "123"}, {"enabled": True, "instructions": "x" * 2001}):
        assert client.patch(url, json={"routineReporting": settings}).status_code == 400
    finish(ctx, key)
    drain(ctx)
    [row] = client.get(url + "/automation/reports").json()["reports"]
    assert row["state"] == "skipped" and row["threadId"] is None
    test = client.post(f"/api/v1/projects/{project['id']}/manager/reports/test")
    assert test.status_code == 202 and test.json()["relink"] == []
    drain(ctx)
    with store_transaction(ctx.task_store.engine) as conn:
        assert conn.scalar(reports.select().with_only_columns(reports.c.state).where(
            reports.c.id == test.json()["id"])) == "delivered"


def test_external_opt_in_requires_channel(setup_env):
    ctx, key, project = setup(setup_env)
    client = setup_env[1]
    response = client.patch(f"/api/v1/tasks/{key}", json={
        "routineReporting": {"enabled": True, "notifyChannels": True},
    })
    assert response.status_code == 409 and response.json()["detail"] == "project_channel_required"
    assert not ctx.task_store.get_task(key)["routineReporting"]["notifyChannels"]


def test_channel_delivery_is_optional_even_when_bound(setup_env):
    ctx, key, project = setup(setup_env, telegram=True)
    client = setup_env[1]
    response = client.patch(f"/api/v1/tasks/{key}", json={
        "routineReporting": {"enabled": True, "notifyChannels": False},
    })
    assert response.status_code == 200
    finish(ctx, key)
    drain(ctx)
    [entry] = client.get(f"/api/v1/tasks/{key}/automation/reports").json()["reports"]
    assert entry["channels"] == [] and entry["threadId"]


@pytest.mark.parametrize("status", ["done", "blocked", "waiting_for_human"])
def test_project_task_updates_are_opt_in_private_and_tool_free(setup_env, status):
    app, client, node, *_ = setup_env
    ctx, _, project = setup(setup_env, telegram=True)
    url = f"/api/v1/projects/{project['id']}/manager"
    profile = {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}
    ctx.registry.register({
        "sandboxId": node["id"], "userId": node["userId"], "token": f"token_{node['id']}", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"], "capabilities": ["workspace-scope", "thread-workspaces",
            "project-workspaces", "project-manager-mcp", "automation-report"],
        "status": "ready", "workspacePath": "/workspace/relay", "workspaceId": node["workspaceId"],
    })

    def transition():
        task = client.post("/api/v1/tasks", json={"title": "Check rollout", "projectId": project["id"]}).json()
        key = task["id"]
        for _ in range(2):
            ctx.task_store.append_event(key, relay_task_event("task.status", key, {
                "status": status, "reason": "Check data", "attention": {"code": "execution_failed"},
            }))
        return key

    transition()
    assert ReportWorker(ctx).store.take() is None
    saved = client.put(url, json={"expectedVersion": project["version"], "agent": profile,
                                  "taskUpdatesEnabled": True, "automationReportsEnabled": False}).json()["project"]
    assert saved["taskUpdatesEnabled"]
    key = transition()
    drain(ctx)
    command = manager._take_command(app, node)
    assert command["logicalAgentId"] == project["botAgentId"]
    assert command["state"]["automation_report"] and not command["state"].get("project_manager")
    assert "Check rollout" in command["state"]["task_goal"]
    answer = json.dumps({"notify": True, "summary": "Check the release."})
    log = json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": answer}})
    manager._complete(app, node, command, command["sessionId"], agent_log=log)
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    drain(ctx)
    with store_transaction(ctx.task_store.engine) as conn:
        [row] = conn.execute(reports.select().where(reports.c.occurrence == key)).mappings()
        assert row["state"] == "delivered" and "Check the release." in row["body"]
        assert not conn.execute(deliveries.select()).first()
    transition()
    assert client.put(url, json={"expectedVersion": saved["version"], "agent": profile,
                                 "taskUpdatesEnabled": False}).is_success
    drain(ctx)
    assert not ctx.registry.take_commands(node["id"], f"token_{node['id']}")
