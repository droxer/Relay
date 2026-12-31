import asyncio
import json

import pytest
from sqlalchemy import update

import test_project_manager_api as manager
from test_execution_review import finish, launch, output, statement
from test_task_guidance import running, mcp_client  # noqa: F401
from test_task_supervision import due, rows, supervision
from relay.api.chat.report_worker import ReportWorker
from relay.persistence.engine import store_transaction
from relay.persistence.tables.reports import reports
from relay.tasks.supervision import policy
from relay.api.chat import execution_review

setup_env = manager.setup_env


def advised(env):
    ctx, key, first, progress = running(env)
    output(env, first, statement("Old billing work."))
    progress(milestoneId="start", summary="Checking billing", scopeDrift=True)
    due(ctx)
    return ctx, key, first, progress


def answer(progress, i):
    pending = progress()
    assert pending["guidance"] == "scope_drift"
    progress(milestoneId=str(i), summary="Trust me, fixed", guidanceOutcome="resolved",
             questionSequence=pending["sequence"])


def take_review(env, ctx):
    due(ctx)
    asyncio.run(ReportWorker(ctx).tick())
    command = manager._take_command(env[0], env[2])
    prompt = command["state"]["task_goal"]
    assert "after guidance" in prompt and "billing page" in prompt
    assert "Old billing" not in prompt and "Trust me" not in prompt
    return command


def test_answer_alone_is_not_evidence(setup_env, monkeypatch):
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    ctx, key, first, progress = advised(setup_env)
    answer(progress, 1)
    due(ctx)
    assert not rows(ctx, reports)
    assert not progress().get("guidance")


def test_recheck_waits_for_cooldown(setup_env):
    ctx, key, first, progress = advised(setup_env)
    answer(progress, 1)
    output(setup_env, first, statement("Still editing the billing page."), 1)
    due(ctx)
    assert not rows(ctx, reports)
    assert rows(ctx, supervision)[0]["phase"] == "milestone"


@pytest.mark.parametrize("finding", ["corrected", "uncertain", "scope_drift"])
def test_reviews_only_new_evidence(setup_env, monkeypatch, finding):
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    ctx, key, first, progress = advised(setup_env)
    answer(progress, 1)
    output(setup_env, first, statement("I reverted the billing page and verified release checks."), 1)
    cmd = take_review(setup_env, ctx)
    finish(setup_env, ctx, cmd, {"verdict": finding, **({} if finding == "uncertain" else {"evidence": 1})})
    assert not progress().get("guidance")
    history = ctx.task_store.get_task(key)["activity"]
    [review] = [a for a in history if a.get("reviewVerdict")]
    assert review["reviewVerdict"] == ("corrected" if finding == "corrected" else "uncertain")
    assert review["guidanceId"] == next(a["guidanceId"] for a in history if a.get("guidanceState") == "requested")


@pytest.mark.parametrize("independent", [True, False])
def test_persistent_drift_overrides_self_report_and_escalates_once(setup_env, monkeypatch, independent):
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    monkeypatch.setattr(execution_review, "REVIEW_INTERVAL", 0)
    if independent:
        ctx, key, first, progress, initial = launch(setup_env)
        finish(setup_env, ctx, initial, {"verdict": "scope_drift", "evidence": 1})
    else:
        ctx, key, first, progress = advised(setup_env)
    for i in (1, 2):
        answer(progress, i)
        output(setup_env, first, statement(f"Editing unrelated billing page section {i}."), i + 3 if independent else i)
        cmd = take_review(setup_env, ctx)
        finish(setup_env, ctx, cmd, {"verdict": "persisting", "evidence": 1})
    due(ctx)
    due(ctx)
    assert len(rows(ctx, reports)) == (3 if independent else 2)
    task = ctx.task_store.get_task(key)
    assert task["status"] == "running"
    assert sum(a.get("guidanceState") == "requested" for a in task["activity"]) == 2
    assert sum(a.get("guidanceState") == "escalated" for a in task["activity"]) == 1
    notices = setup_env[1].get("/api/v1/notifications").json()["notifications"]
    assert sum(n["kind"] == "project_task_decision" for n in notices) == 1


def test_uncertain_followup_waits_for_new_evidence(setup_env, monkeypatch):
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    monkeypatch.setattr(execution_review, "REVIEW_INTERVAL", 0)
    ctx, key, first, progress = advised(setup_env)
    answer(progress, 1)
    output(setup_env, first, statement("Looking at the billing page."), 1)
    finish(setup_env, ctx, take_review(setup_env, ctx), {"verdict": "uncertain"})
    due(ctx)
    assert len(rows(ctx, reports)) == 1
    assert not progress()["question"]
    output(setup_env, first, statement("Verified release after reverting billing."), 2)
    finish(setup_env, ctx, take_review(setup_env, ctx), {"verdict": "corrected", "evidence": 2})
    reviews = [a for a in ctx.task_store.get_task(key)["activity"] if a.get("reviewVerdict")]
    assert [a["reviewVerdict"] for a in reviews] == ["uncertain", "corrected"]
    assert reviews[0]["guidanceId"] == reviews[1]["guidanceId"]


def test_owner_changes_goal_before_followup_finishes(setup_env, monkeypatch):
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    ctx, key, first, progress = advised(setup_env)
    answer(progress, 1)
    output(setup_env, first, statement("Editing the billing page."), 1)
    command = take_review(setup_env, ctx)
    ctx.task_store.update_task(key, {"title": "Update billing"})
    finish(setup_env, ctx, command, {"verdict": "persisting", "evidence": 1})
    assert not progress().get("guidance")
    assert rows(ctx, reports)[0]["state"] == "skipped"


@pytest.mark.parametrize("reason", ["stalled", "repeated_error"])
def test_followup_uses_actual_advice_and_records_reported_usage(setup_env, monkeypatch, reason):
    monkeypatch.setattr(policy, "COOLDOWN", 0)
    app, client, node, *_ = setup_env
    ctx, key, first, progress = running(setup_env)
    if reason == "repeated_error":
        for i in range(3):
            progress(milestoneId=f"error{i}", summary="Check failed", errorCode="check_failed")
    due(ctx)
    pending = progress()
    assert pending["guidance"] == reason
    progress(milestoneId="answered", summary="Investigating", questionSequence=pending["sequence"])
    output(setup_env, first, statement("Switched to a clean build and verified the release."))
    due(ctx)
    asyncio.run(ReportWorker(ctx).tick())
    cmd = manager._take_command(app, node)
    assert pending["question"] in cmd["state"]["task_goal"]
    response = client.post(f"/api/v1/daemon-nodes/{node['id']}/events", json={
        "type": "run.completed", "commandId": cmd["id"], "leaseId": cmd["leaseId"],
        "sessionId": cmd["sessionId"], "runId": cmd["runId"], "agent": cmd["agent"], "exitCode": 0,
        "agentLog": statement(json.dumps({"verdict": "corrected", "evidence": 1})),
        "tokenUsage": {"input": 12, "output": 8, "cache": 0, "total": 20},
    }, headers={"Authorization": f"Bearer token_{node['id']}"})
    assert response.is_success

    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    asyncio.run(ReportWorker(ctx).tick())
    [review] = [a for a in ctx.task_store.get_task(key)["activity"] if a.get("reviewVerdict")]
    assert review["reviewVerdict"] == "corrected" and review["reviewTokens"] == 20
