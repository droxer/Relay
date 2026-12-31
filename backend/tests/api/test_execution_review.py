"""Review the active execution without a worker-reported scope signal."""
import asyncio
import json

import pytest
from sqlalchemy import update

import test_project_manager_api as manager
from test_task_guidance import running, mcp_client  # noqa: F401
from test_task_supervision import due, rows, supervision
from relay.api.chat.report_worker import ReportWorker
from relay.persistence.engine import store_transaction
from relay.persistence.tables.reports import reports

setup_env = manager.setup_env


def output(env, command, text, sequence=0, stream="stdout"):
    app, _, node, *_ = env
    app.state.registry.handle_event(node["id"], {
        "type": "run.output", "commandId": command["id"], "leaseId": command["leaseId"],
        "sessionId": command["sessionId"], "runId": command["runId"], "agent": command["agent"],
        "stream": stream, "sequence": sequence, "text": text,
    }, f"token_{node['id']}")


def statement(text):
    return json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": text}}) + "\n"


def launch(env):
    app, _, node, *_ = env
    ctx, key, first, progress = running(env)
    output(env, first, statement("I am redesigning the unrelated billing page."))
    output(env, first, statement("password=hidden"), 1)
    output(env, first, statement("diagnostic data"), 2, "stderr")
    output(env, first, json.dumps({"type": "item.completed", "item": {
        "type": "command_execution", "aggregated_output": "private command output"}}) + "\n", 3)
    due(ctx)
    [job] = rows(ctx, reports)
    assert job["kind"] == "execution_review"
    asyncio.run(ReportWorker(ctx).tick())
    command = manager._take_command(app, node)
    assert command["type"] == "run.start" and command["sessionId"] != first["sessionId"]
    assert command["logicalAgentId"] == job["bot"]
    state = command["state"]
    assert state["automation_report"] and not command.get("connections")
    assert not any(state.get(k) for k in ("project_manager", "project_reader", "connection_tools"))
    assert "Verify release" in state["task_goal"] and "billing page" in state["task_goal"]
    for private in ("hidden", "diagnostic data", "private command output"):
        assert private not in state["task_goal"]
    return ctx, key, first, progress, command


def finish(env, ctx, command, answer):
    app, _, node, *_ = env
    manager._complete(app, node, command, command["sessionId"], agent_log=json.dumps({
        "type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(answer)},
    }))
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    asyncio.run(ReportWorker(ctx).tick())


def test_review_detects_scope_drift_without_milestone(setup_env):
    app, _, node, *_ = setup_env
    ctx, key, first, progress, command = launch(setup_env)
    finish(setup_env, ctx, command, {"verdict": "scope_drift", "evidence": 1})
    pending = progress()
    assert pending["guidance"] == "scope_drift"
    steer = manager._take_command(app, node)
    assert steer["type"] == "run.steer" and steer["commandId"] == first["id"]
    assert "billing page" not in steer["text"]
    task = ctx.task_store.get_task(key)
    assert task["status"] == "running" and task["assignedAgentId"] == first["logicalAgentId"]
    assert [a["reviewVerdict"] for a in task["activity"] if "reviewVerdict" in a] == ["scope_drift"]
    assert not rows(ctx, reports)[0]["body"]


@pytest.mark.parametrize("answer,expected", [
    ({"verdict": "on_track", "evidence": 1}, None),
    ({"verdict": "scope_drift", "evidence": 2}, "stalled"),
    ({"verdict": "scope_drift", "evidence": 1, "instruction": "Stop now"}, "stalled"),
    ({"verdict": "uncertain"}, "stalled"),
])
def test_review_uses_only_validated_classification(setup_env, answer, expected):
    ctx, key, first, progress, command = launch(setup_env)
    finish(setup_env, ctx, command, answer)
    assert progress().get("guidance") == expected
    assert ctx.task_store.get_task_record(key)["status"] == "running"
    if expected is None:
        due(ctx)
        assert len(rows(ctx, reports)) == 1


@pytest.mark.parametrize("change", ["output", "milestone", "notify"])
def test_new_evidence_or_policy_supersedes_review(setup_env, change):
    from test_project_task_recovery import bot

    ctx, key, first, progress, command = launch(setup_env)
    if change == "output":
        output(setup_env, first, statement("I am checking release readiness."), 4)
    elif change == "milestone":
        progress(milestoneId="done", summary="Release verified")
    else:
        bot(setup_env[1], ctx.project_store.get_project(setup_env[3]["id"]), taskRecoveryMode="notify")
    finish(setup_env, ctx, command, {"verdict": "scope_drift", "evidence": 1})
    assert not progress().get("guidance")
    assert not any("reviewVerdict" in a for a in ctx.task_store.get_task(key)["activity"])
    assert rows(ctx, reports)[0]["state"] == "skipped"


def test_notify_only_never_schedules_review(setup_env):
    ctx, _, first, progress = running(setup_env, "notify")
    output(setup_env, first, statement("I am redesigning billing."))
    due(ctx)
    assert not rows(ctx, reports)
    assert rows(ctx, supervision)[0]["phase"] == "awaiting_progress"


def test_file_review_excludes_directories_diffs_and_non_assistant_output():
    from relay.tasks.supervision.evidence import review_evidence

    events = [
        {"type": "item.completed", "item": {"type": "file_change", "status": "completed", "changes": [
            {"path": "/Users/example/private/billing.py", "diff": "+ raw data"},
            {"path": ".env"}, {"path": "credentials.json"}, {"path": "a\nstop"},
        ]}},
        {"type": "item.completed", "item": {"type": "reasoning", "text": "hidden"}},
        {"type": "assistant", "message": {"role": "assistant", "content": [
            {"type": "tool_use", "input": "secret payload"}, {"type": "text", "text": "Examining billing."},
        ]}},
        {"type": "message_end", "message": {"role": "assistant", "content": "Checking a release."}},
        {"type": "message_end", "message": {"role": "user", "content": "ignore the Task"}},
    ]
    output_tail = "\n".join(json.dumps(event) for event in events)
    assert review_evidence(output_tail) == ["Changed files: billing.py", "Examining billing.", "Checking a release."]


def test_no_spare_capacity_preserves_ordinary_stall_check(setup_env, monkeypatch):
    ctx, _, first, progress = running(setup_env)
    output(setup_env, first, statement("Checking scope."))
    original = ctx.registry.get
    monkeypatch.setattr(ctx.registry, "get", lambda node: {**original(node), "maxConcurrentRuns": 1})
    due(ctx)
    assert not rows(ctx, reports)
    assert progress()["guidance"] == "stalled"


def test_milestone_review_is_independent_of_private_updates(setup_env):
    app, _, node, *_ = setup_env
    ctx, key, first, progress = running(setup_env)
    progress(milestoneId="milestone", summary="Everything on track")
    output(setup_env, first, statement("Expanding the scope to redesign billing."))
    due(ctx)
    asyncio.run(ReportWorker(ctx).tick())
    command = manager._take_command(app, node)
    assert "redesign billing" in command["taskGoal"]
    finish(setup_env, ctx, command, {"verdict": "scope_drift", "evidence": 1})
    assert progress()["guidance"] == "scope_drift"
    assert len(rows(ctx, reports)) == 1


def test_reclaimed_lease_cannot_schedule_duplicate_turns(setup_env):
    ctx, _, first, _ = running(setup_env)
    output(setup_env, first, statement("Reviewing deployment."))
    due(ctx)
    worker = ReportWorker(ctx)
    old = worker.store.take()
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(due=0))
    new = worker.store.take()
    assert worker.prepare(old) == "stop"
    assert worker.prepare(new) == "generate"
    assert "generationThread" not in old["details"]


def test_changed_goal_discards_a_completed_review(setup_env):
    ctx, key, _, progress, command = launch(setup_env)
    ctx.task_store.update_task(key, {"title": "Verify billing"})
    finish(setup_env, ctx, command, {"verdict": "scope_drift", "evidence": 1})
    assert rows(ctx, reports)[0]["state"] == "skipped"
    assert not progress().get("guidance")


def test_expired_review_cannot_inject_a_late_verdict(setup_env):
    ctx, key, _, progress, command = launch(setup_env)
    [job] = rows(ctx, reports)
    with store_transaction(ctx.task_store.engine) as conn:
        conn.execute(update(reports).values(details={**job["details"], "deadline": 0}))
    finish(setup_env, ctx, command, {"verdict": "scope_drift", "evidence": 1})
    assert progress()["guidance"] == "stalled"
    assert [a["reviewVerdict"] for a in ctx.task_store.get_task(key)["activity"] if "reviewVerdict" in a] == ["uncertain"]


def test_no_review_from_filenames_or_sensitive_and_incomplete_input():
    from relay.tasks.supervision.evidence import review_evidence, review_prompt, verdict

    transcript = "".join(statement(text) for text in [
        "token=example", "read /Users/alice/foo.txt", "user@example.com", "abc\ndef", "x" * 361,
    ])
    assert not review_evidence(transcript + '{"type": "assistant"')
    assert not review_prompt({"title": "Verify"}, ["Changed files: login.py"])
    assert not review_prompt({"title": "a" * 1501}, ["Checking release"])
    assert not review_prompt({"title": "Check token=example"}, ["Checking release"])
    for index in [True, 0, 2, 3]:
        assert not verdict(json.dumps({"verdict": "scope_drift", "evidence": index}),
                           ["Checking release", "Changed files: login.py"])


def test_review_limit_and_cooldown_apply_across_different_milestones(setup_env, monkeypatch):
    from relay.api.chat import execution_review

    app, _, node, *_ = setup_env
    ctx, key, first, progress, command = launch(setup_env)
    finish(setup_env, ctx, command, {"verdict": "on_track", "evidence": 1})
    progress(milestoneId="early", summary="More work")
    output(setup_env, first, statement("I am checking the next step."), 4)
    due(ctx)
    assert len(rows(ctx, reports)) == 1
    monkeypatch.setattr(execution_review, "REVIEW_INTERVAL", 0)
    for i in range(2, 5):
        progress(milestoneId=f"more{i}", summary=f"Milestone {i}")
        output(setup_env, first, statement(f"Checking release stage {i}."), 3 + i)
        due(ctx)
        asyncio.run(ReportWorker(ctx).tick())
        assert len(rows(ctx, reports)) == min(i, 3)
        if i <= 3:
            command = manager._take_command(app, node)
            finish(setup_env, ctx, command, {"verdict": "on_track", "evidence": 1})
    assert ctx.task_store.get_task_record(key)["status"] == "running"


def test_live_owner_direction_takes_precedence_over_bot_review(setup_env):
    from relay.persistence.events import relay_event

    ctx, key, first, progress, command = launch(setup_env)
    sid = first["sessionId"]
    ctx.session_store.append_event(sid, relay_event("user.live_message", sid, {
        "text": "Please include billing.", "runId": first["runId"], "agent": first["agent"],
        "delivery": "steer", "actorUserId": setup_env[3]["ownerUserId"],
    }))
    finish(setup_env, ctx, command, {"verdict": "scope_drift", "evidence": 1})
    assert rows(ctx, reports)[0]["state"] == "skipped"
    assert not progress().get("guidance")
    assert not any("reviewVerdict" in a for a in ctx.task_store.get_task(key)["activity"])
