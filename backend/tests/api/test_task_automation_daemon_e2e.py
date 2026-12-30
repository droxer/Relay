"""Standalone and Project work reaches the real daemon through manual/scheduled starts."""
import asyncio
from datetime import UTC, datetime, timedelta

import json

import httpx
from cryptography.fernet import Fernet
import pytest
from relay.api.chat.report_worker import ReportWorker

from automation_helpers import DAILY_TRIGGERS
from daemon_e2e import DaemonE2E, eventually


@pytest.fixture
def task_daemon(tmp_path, monkeypatch):
    h = DaemonE2E(tmp_path, monkeypatch)
    try:
        h.setup()
        yield h
    finally:
        h.close()


@pytest.mark.integration
@pytest.mark.parametrize("scope", ["standalone", "project"])
@pytest.mark.parametrize(("entry", "acceptance_policy"), [
    ("task", None), ("task", "human"), ("manual", None), ("schedule", None), ("webhook", None), ("manual", "human"),
])
def test_task_and_automation_execution_scope_and_occurrence_ledger(task_daemon, scope, entry, acceptance_policy):
    h = task_daemon
    scheduler = h.scheduler()
    automation = entry != "task"
    if entry in ("schedule", "manual") or acceptance_policy == "human":
        fault = "stale-completion-report" if entry == "manual" else "omit-completion-report"
        (h.root / "faults.json").write_text(json.dumps({"kind": fault}))
    source = h.post("/tasks", {
        "title": f"{scope} {entry}", "assignedAgentId": h.agent["id"],
        **({"acceptancePolicy": acceptance_policy} if acceptance_policy else {}),
        **({"projectId": h.project["id"]} if scope == "project" else {"computerId": h.agent["computerId"]}),
        **({"isRoutine": True, "routineState": "active",
            "routineTriggers": [{"kind": "webhook"}] if entry == "webhook" else DAILY_TRIGGERS}
           if automation else {}),
    }, 201)
    assert source["acceptancePolicy"] == (acceptance_policy or "automatic")
    assert source["permissionMode"] == ("ask" if automation else "yolo")
    if entry in ("schedule", "webhook"):
        if entry == "webhook":
            secret = h.post(f"/tasks/{source['id']}/automation/webhook-secret", {}, 201)["secret"]
            response = h.client.post(f"/api/v1/automations/{source['id']}/webhook",
                                     json={"ref": "main"}, headers={"X-Relay-Automation-Token": secret})
            assert response.status_code == 202, response.text
        else:
            scheduler.automations.tick(datetime.now(UTC) + timedelta(days=2))
        asyncio.run(scheduler.tick())
        task, = [item for item in h.ctx.task_store.list_tasks() if item.get("sourceRoutineId") == source["id"]]
        sid, = task["linkedSessionIds"]
    else:
        response = h.post(f"/tasks/{source['id']}/runs", {}, 202)
        assert response["dispatch"]["state"] == "started", response
        task, sid = response["task"], response["session"]["id"]
    completed = h.settled(sid, 1)
    expected_status = "review" if acceptance_policy == "human" else "done"
    finished = eventually(lambda: (item if (item := h.ctx.task_store.get_task(task["id"]))["status"] == expected_status else None))
    if entry in ("schedule", "manual") or acceptance_policy == "human":
        assert completed["nextSteps"] == ["Compare this edition with yesterday"]
        assert completed["workOutcome"] == ("needs_review" if acceptance_policy == "human" else "unverified")
        assert not finished.get("waitingRequest")
    if entry == "manual":
        assert any(row.get("reason") == "run_id_mismatch" for row in h.traces() if row["kind"] == "warn")
    assert finished["linkedSessionIds"] == [sid]
    assert completed.get("projectId") == (h.project["id"] if scope == "project" else None)
    assert not completed.get("teamId")
    launch, = [item for item in h.traces() if item["kind"] == "launch"]
    command = h.ctx.daemon_store.get_command(launch["commandId"])["command"]
    assert command["state"]["task_decision_only"] is True
    assert command.get("_permissionMode") == (None if automation else "yolo")
    assert command["workspaceScope"]["taskId"] == task["id"]
    if scope == "project":
        assert command["workspaceLayout"] == "project"
        assert command["workspaceSubpath"] == h.project["workspaceSubpath"]
    else:
        assert command["workspaceLayout"] == "task"
        assert source["id"] in command["workspaceSubpath"]
    assert not h.ctx.daemon_store.list_active_runs(h.node_id)
    # A settled occurrence never becomes a second execution on another tick.
    asyncio.run(scheduler.tick())
    assert len([item for item in h.traces() if item["kind"] == "launch"]) == 1
    response = h.client.get(f"/api/v1/tasks/{source['id']}/runs")
    assert response.status_code == 200, response.text
    row, = response.json()["runs"]
    assert row["taskId"] == task["id"]
    assert row["status"] == expected_status
    assert bool(row["endedAt"]) == (expected_status == "done")
    assert row["sessionIds"] == [sid]
    if automation:
        assert task["id"] != source["id"]
        assert finished["sourceRoutineId"] == source["id"]
        assert row["triggerKind"] == entry
        definition = h.ctx.task_store.get_task(source["id"])
        assert definition["routineState"] == "active"
        assert not definition.get("executionOwner")


@pytest.mark.integration
def test_project_automation_reports_once_to_linked_chat(tmp_path, monkeypatch):
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", Fernet.generate_key().decode())
    h = DaemonE2E(tmp_path, monkeypatch)
    sent = []

    async def transport(self, request, **kwargs):
        assert request.url.host == "api.telegram.org"
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"ok": True, "result": {"message_id": 91}}, request=request)

    try:
        h.setup()
        monkeypatch.setattr(httpx.AsyncClient, "send", transport)
        owner = h.project["ownerUserId"]
        store = h.ctx.chat_store
        channel = store.create_integration({
            "provider": "telegram", "config": {"delivery": "relay", "publicBaseUrl": "https://relay.test"},
            "secrets": {"botToken": "test"},
        }, owner_user_id=owner)["id"]
        target = {"integrationId": channel, "provider": "telegram", "externalUserId": "42", "conversationId": "42"}
        code = store.channel_link_code(target, store.connection_settings(channel))
        store.link_channel_account(channel, "telegram", code, owner)
        store.check_integration(channel, provider_health=(True, "ok"))
        store.activate_integration(channel)
        response = h.client.put(f"/api/v1/projects/{h.project['id']}/manager", json={
            "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
            "expectedVersion": h.project["version"], "telegramIntegrationId": channel,
        })
        assert response.status_code == 200, response.text
        routine = h.post("/tasks", {
            "title": "Digest", "assignedAgentId": h.agent["id"], "projectId": h.project["id"],
            "acceptancePolicy": "automatic", "isRoutine": True, "routineState": "active", "routineTriggers": [],
            "routineReporting": {"enabled": True, "notifyChannels": True, "mode": "always"},
        }, 201)
        run = h.post(f"/tasks/{routine['id']}/runs", {}, 202)
        h.settled(run["session"]["id"], 1)
        eventually(lambda: h.ctx.task_store.get_task(run["task"]["id"])["status"] == "done")

        def delivered():
            asyncio.run(ReportWorker(h.ctx).tick())
            return sent

        eventually(delivered, timeout=15)
        asyncio.run(ReportWorker(h.ctx).tick())
        [message] = sent
        assert message["chat_id"] == 42
        assert "Three issues need review" in message["text"], message
        assert len([item for item in h.traces() if item["kind"] == "launch"]) == 2
    finally:
        h.close()


@pytest.mark.integration
def test_task_usage_from_runtime_to_run_ledger(tmp_path, monkeypatch):
    h = DaemonE2E(tmp_path, monkeypatch, executor_kind="opencode")
    try:
        h.setup(create_project=False)
        task = h.post("/tasks", {
            "title": "Check deployment", "assignedAgentId": h.agent["id"], "computerId": h.agent["computerId"],
        }, 201)
        path = f"/tasks/{task['id']}/runs"
        started = h.post(path, {}, 202)
        h.settled(started["session"]["id"], 1)
        row, = h.client.get("/api/v1" + path).json()["runs"]
        assert row["usage"] == {
            "runCount": 1, "reportedRuns": 1, "costUsd": 0.0125,
            "tokens": {"input": 12, "output": 7, "cacheRead": 30, "cacheWrite": 2, "cache": 32, "total": 51},
        }
    finally:
        h.close()
