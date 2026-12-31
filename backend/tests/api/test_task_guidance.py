from fastapi.testclient import TestClient
import pytest

import test_project_manager_api as manager
from test_project_bot_task_routing import start_with_bot
from test_relay_mcp_work import call, credential
from test_targeted_consultation_api import _started_event
from test_task_supervision import due, rows, supervision
from relay.api.chat.report_worker import ReportWorker
from relay.api.threads.live_messages import settle_live_message

setup_env = manager.setup_env


@pytest.fixture(autouse=True)
def mcp_client(setup_env, monkeypatch):
    # These tests drive the worker explicitly. Do not race its initial background tick.
    monkeypatch.setattr(ReportWorker, "start", lambda self: None)
    with TestClient(setup_env[0]) as client:
        yield client


def running(env, mode="assisted", live=True):
    app, _, node, *_ = env
    if live:
        # The fixture's planner uses Codex, the builder uses Claude.
        env = (*env[:4], env[5], env[4])
    capabilities = ("automation-report", "live-messages") if live else ("automation-report",)
    task, first, _ = start_with_bot(env, mode=mode, reports=capabilities)
    app.state.registry.handle_event(node["id"], _started_event(first), f"token_{node['id']}")
    writer = credential(app, node, first)
    client = env[1]
    return app.state.context, task["id"], first, lambda **args: call(client, writer, "relay_task_progress", **args)


@pytest.mark.parametrize("outcome", ["delivered", "unavailable", "unknown", "failed"])
def test_guidance_never_stops_or_impersonates_owner(setup_env, outcome):
    app, _, node, *_ = setup_env
    ctx, key, first, progress = running(setup_env)
    due(ctx)
    pending = progress()
    assert pending["guidance"] == "stalled"
    steer = manager._take_command(app, node)
    assert steer["type"] == "run.steer" and steer["commandId"] == first["id"]
    assert "relay_task_progress" in steer["text"] and "Check progress against" in steer["text"]
    assert not any(k.startswith("_") for k in steer)
    event = {"commandId": steer["id"], "targetCommandId": first["id"], "outcome": outcome,
             **{k: steer[k] for k in ("sessionId", "runId", "agent", "messageId", "leaseId")}}
    for _ in range(2):
        assert not settle_live_message(ctx, node["id"], event)
    due(ctx)
    assert not ctx.registry.take_commands(node["id"], f"token_{node['id']}")
    answer = dict(milestoneId="checked", summary="Tests passed", questionSequence=pending["sequence"], guidanceOutcome="resolved")
    assert not progress(**answer)["duplicate"]
    assert progress(**answer)["duplicate"]
    assert progress()["question"] is None
    saved = ctx.task_store.get_task(key)
    assert saved["status"] == "running"
    assert [a["guidanceState"] for a in saved["activity"] if "guidanceState" in a] == ["requested", outcome, "resolved"]
    assert not any(e["type"] == "user.live_message" for e in ctx.session_store.get_session(first["sessionId"])["events"])


@pytest.mark.parametrize("mode", ["notify", "assisted", "autonomous"])
def test_repeated_errors_and_scope_signals(setup_env, mode):
    ctx, key, _, progress = running(setup_env, mode, live=False)
    for i in range(3):
        progress(summary=f"Attempt {i}", milestoneId=str(i), errorCode="BUILD_FAILED")
        due(ctx)
        if i < 2 or mode == "notify":
            assert not progress().get("guidance")
    if mode == "notify":
        return
    pending = progress()
    assert pending["guidance"] == "repeated_error"
    progress(milestoneId="change", summary="Changed approach", questionSequence=pending["sequence"], guidanceOutcome="resolved")
    progress(milestoneId="drift", summary="New work outside scope", scopeDrift=True)
    due(ctx)
    assert not progress().get("guidance")  # cool down


def test_scope_guidance_without_live_delivery(setup_env):
    ctx, key, _, progress = running(setup_env, live=False)
    progress(milestoneId="drift", summary="New work outside scope", scopeDrift=True)
    due(ctx)
    assert progress()["guidance"] == "scope_drift"
    assert rows(ctx, supervision)[0]["phase"] == "awaiting_progress"


def test_switching_to_notify_revokes_pending_guidance(setup_env):
    from test_project_task_recovery import bot

    _, client, node, project, *_ = setup_env
    ctx, key, _, progress = running(setup_env)
    due(ctx)
    assert progress()["guidance"] == "stalled"
    bot(client, ctx.project_store.get_project(project["id"]), taskRecoveryMode="notify")
    assert not ctx.registry.take_commands(node["id"], f"token_{node['id']}")
    assert progress()["question"] is None
    progress(milestoneId="ok", summary="Checks passed")
    assert ctx.task_store.get_task_record(key)["status"] == "running"


def test_two_unsuccessful_attempts_notify_owner_once(setup_env, monkeypatch):
    from relay.tasks.supervision import policy

    _, client, *_ = setup_env
    ctx, key, _, progress = running(setup_env, live=False)
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    for i, reason in enumerate(("stalled", "unresolved")):
        due(ctx)
        pending = progress()
        assert pending["guidance"] == reason
        progress(milestoneId=str(i), summary="Still blocked", questionSequence=pending["sequence"], guidanceOutcome="unresolved")
    due(ctx)
    due(ctx)
    assert not progress().get("guidance")
    notices = client.get("/api/v1/notifications").json()["notifications"]
    assert sum(n["kind"] == "project_task_decision" for n in notices) == 1
    history = ctx.task_store.get_task(key)["activity"]
    assert sum(a.get("guidanceState") == "escalated" for a in history) == 1
    assert ctx.task_store.get_task_record(key)["status"] == "running"


def test_early_answer_suppresses_live_reminder(setup_env):
    _, _, node, *_ = setup_env
    ctx, key, _, progress = running(setup_env)
    due(ctx)
    progress(summary="Back on track", milestoneId="m1", guidanceOutcome="resolved", questionSequence=progress()["sequence"])
    assert not ctx.registry.take_commands(node["id"], f"token_{node['id']}")
    assert ctx.task_store.get_task_record(key)["status"] == "running"


def test_next_worker_turn_gets_advice_without_live_channel(setup_env):
    import json
    from test_project_work_delegation import finish

    app, _, node, *_ = setup_env
    ctx, key, first, progress = running(setup_env, live=False)
    progress(milestoneId="drift", summary="Do not relay this text", scopeDrift=True)
    due(ctx)
    bot = ctx.task_store.get_task_record(key)["supervision"]["botAgentId"]
    finish(app, node, first, {"status": "continue", "messages": [
        {"kind": "question", "toAgentId": bot, "text": "What should I verify?"},
    ]})
    advisor = manager._take_command(app, node)
    assert advisor["logicalAgentId"] == bot
    ctx.registry.handle_event(node["id"], _started_event(advisor), f"token_{node['id']}")
    manager._complete(app, node, advisor, first["sessionId"],
                      agent_log=json.dumps({"type": "result", "result": "Check the release."}))
    resumed = manager._take_command(app, node)
    assert resumed["logicalAgentId"] == first["logicalAgentId"]
    assert "Recheck the original Task goal" in resumed["state"]["task_goal"]
    assert "Do not relay this text" not in resumed["taskGoal"]


def test_guidance_budget_survives_reconciliation(setup_env, monkeypatch):
    from relay.tasks.supervision import policy

    ctx, key, _, progress = running(setup_env, live=False)
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    for i in range(3):
        progress(milestoneId=f"scope{i}", summary="Out of scope", scopeDrift=True)
        due(ctx)
        pending = progress()
        assert pending["guidance"] == "scope_drift"
        progress(milestoneId=str(i), summary="Fixed", questionSequence=pending["sequence"], guidanceOutcome="resolved")
    progress(milestoneId="again", summary="New drift", scopeDrift=True)
    due(ctx)
    assert not progress().get("guidance")
    assert len([e for e in ctx.task_store.get_task(key)["events"] if e.get("guidance")]) == 3
