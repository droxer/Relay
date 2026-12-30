"""Project recovery follows failures, including work the owner started directly."""
import asyncio

import pytest

from relay.api.chat.report_worker import ReportWorker
from relay.collaboration.workflow.events import bot_retry_allowed
from relay.persistence.events import relay_task_event
from relay.persistence.session.reducer import materialize_events
from relay.persistence.tables.reports import reports, supervision as inbox
from relay.tasks.dispatch_failure import record_dispatch_failure
from test_parallel_workflows import configure
import test_task_supervision as supervision
from test_task_workflows import start_task, take, task_workflow
from test_team_workflows import workflow_world
from test_workflow_progression import decision, finish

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


def decisions(ctx, project):
    return [item for item in ctx.notification_store.list_for_user(project["ownerUserId"])["notifications"]
            if item["kind"] == "project_task_decision"]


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
    [notice] = decisions(ctx, project)
    assert notice["data"] == {
        "taskId": task["id"], "projectId": project["id"], "botAgentId": project["botAgentId"],
        "title": "Build", "number": task["number"], "status": "blocked",
    }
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
    assert len(decisions(ctx, project)) == int(change in ("edit", "downgrade"))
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
    assert len(decisions(ctx, project)) == 1
    assert all(not row["body"] for row in supervision.rows(ctx, reports))


@pytest.mark.parametrize("isolated", [False, True])
def test_workflow_retries_only_isolated_step_once(monkeypatch, isolated):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        if isolated:
            node = configure(app, node, payload)
        project = bot(client, project, taskRecoveryMode="autonomous")
        task, _ = task_workflow(client, project, payload, permissionMode="ask")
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


def test_cannot_enable_recovery_through_chat_service(monkeypatch):
    with workflow_world(monkeypatch) as (_, client, _, _, project, _):
        response = client.put(f"/api/v1/projects/{project['id']}/manager",
            headers={"Authorization": "Bearer chat-test", "x-relay-user-id": project["ownerUserId"]},
            json={"expectedVersion": project["version"], "taskRecoveryMode": "autonomous",
                  "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}})
        assert response.status_code == 403


@pytest.mark.parametrize("kind", ["approval", "budget", "question"])
def test_waits_never_trigger_execution(setup_env, kind):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskRecoveryMode="autonomous")
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"], "ownerUserId": project["ownerUserId"]})
    question = {"kind": kind, "questionId": "ask", "inputQuestion": "Which environment?"}
    ctx.task_store.update_task(task["id"], {"status": "waiting_for_human", "statusRequest": question})
    tick(ctx)
    assert ctx.task_store.get_task_record(task["id"])["waitingRequest"] == question
    [item] = activity(ctx, task)
    assert item["recoveryAction"] == "suggest"
    assert {"approval": "approval", "budget": "budget", "question": "Which environment?"}[kind] in item["message"]


@pytest.mark.parametrize("case", ["gate", "cancelled", "unconfirmed", "edited", "manual_retry", "multiple"])
def test_parallel_step_recovery_defers_to_owner(monkeypatch, case):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        node = configure(app, node, payload)
        project = bot(client, project, taskRecoveryMode="autonomous")
        task, _ = task_workflow(client, project, payload, permissionMode="ask")
        session = start_task(client, task)
        first, sibling = take(ctx.registry, node)
        finish(ctx.registry, node, sibling, {} if case == "multiple" else {"Design": "done"})
        if case == "cancelled":
            finish(ctx.registry, node, first, {}, type="run.cancelled", reason="Stopped")
        elif case == "unconfirmed":
            finish(ctx.registry, node, first, {}, type="run.failed", exitCode=1, runtimeInputUnconfirmed=True)
        else:
            finish(ctx.registry, node, first, {})
        if case == "edited":
            ctx.task_store.update_task(task["id"], {"description": "New instructions"})
        if case == "manual_retry":
            current = ctx.session_store.get_session(session["id"])
            response = client.post(f"/api/v1/threads/{session['id']}/workflow-decisions", json=decision(current, "retry"))
            assert response.is_success
            assert len(take(ctx.registry, node)) == 1
        if case == "gate":
            run = ctx.session_store.get_session(session["id"])["workflowRuns"][-1]
            run["assignments"][0]["awaitApproval"] = True
            assert not bot_retry_allowed(run, first["assignmentId"])
            return
        tick(ctx)
        assert take(ctx.registry, node) == []
        assert all(a["recoveryAction"] == "suggest" for a in activity(ctx, task))


def test_suggests_compatible_project_agent_without_reassigning(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, _, _, project, payload):
        ctx = app.state.context
        project = bot(client, project)
        source, other = payload["memberAgentIds"]
        task = client.post("/api/v1/tasks", json={
            "title": "Investigate", "projectId": project["id"], "assignedAgentId": source,
        }).json()
        record_dispatch_failure(ctx.task_store, task, code="agent_offline", message="Offline")
        tick(ctx)
        [suggestion] = activity(ctx, task)
        assert ctx.agent_store.get_agent(other)["displayName"] in suggestion["message"]
        assert ctx.task_store.get_task_record(task["id"])["assignedAgentId"] == source


def test_recovery_lease_loss_and_duplicate_processing(setup_env):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskRecoveryMode="autonomous", taskUpdatesEnabled=True)
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"],
        "ownerUserId": project["ownerUserId"], "status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="configuration_pending", message="Pending")
    worker = ReportWorker(ctx)
    job = worker.store.take()
    asyncio.run(worker.process({**job, "lease": "expired"}))
    assert activity(ctx, task) == []
    asyncio.run(worker.process(job))
    asyncio.run(worker.process(job))
    assert [item["recoveryAction"] for item in activity(ctx, task)] == ["retry"]
    [report] = supervision.rows(ctx, reports)
    assert "Retry queued" in report["body"]


def test_later_parallel_failure_gets_updated_guidance(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        node = configure(app, node, payload)
        project = bot(client, project)
        task, _ = task_workflow(client, project, payload, permissionMode="ask")
        start_task(client, task)
        first, sibling = take(ctx.registry, node)
        finish(ctx.registry, node, first, {})
        tick(ctx)
        finish(ctx.registry, node, sibling, {})
        tick(ctx)
        first_note, second_note = activity(ctx, task)
        assert "Step 1" in first_note["message"] and "Steps 1, 2" in second_note["message"]


@pytest.mark.parametrize("case", ["success", "yolo", "connections", "new_grant"])
def test_recovery_respects_execution_permissions(monkeypatch, case):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        node = configure(app, node, payload)
        project = bot(client, project, taskRecoveryMode="autonomous", taskUpdatesEnabled=True)
        patch = {"permissionMode": "yolo" if case == "yolo" else "ask"}
        task, _ = task_workflow(client, project, payload, **patch)
        start_task(client, task)
        first, sibling = take(ctx.registry, node)
        finish(ctx.registry, node, sibling, {"Design": "preserved"})
        finish(ctx.registry, node, first, {})
        if case == "connections":
            read = ctx.daemon_store.get_command
            def with_grant(command_id):
                record = read(command_id)
                if command_id == first["id"]:
                    record["command"]["connections"] = [{"id": "grant"}]
                return record
            monkeypatch.setattr(ctx.daemon_store, "get_command", with_grant)
        if case == "new_grant":
            monkeypatch.setattr(ctx.registry, "connection_grant_resolver", lambda *_: [{"id": "grant"}])
        tick(ctx)
        if case != "success":
            assert not take(ctx.registry, node)
            assert activity(ctx, task)[0]["recoveryAction"] == "suggest"
            return
        [retry] = take(ctx.registry, node)
        finish(ctx.registry, node, retry, {"Design": "recovered"})
        [synthesis] = take(ctx.registry, node)
        assert "preserved" in synthesis["state"]["assignment_brief"]
        assert "recovered" in synthesis["state"]["assignment_brief"]
        assert "Retry queued" in supervision.rows(ctx, reports)[0]["body"]


def test_pending_retry_update_is_dropped_after_owner_cancellation(setup_env):
    from relay.api.chat.task_recovery import recover

    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskRecoveryMode="autonomous", taskUpdatesEnabled=True)
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"],
        "ownerUserId": project["ownerUserId"], "status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="configuration_pending", message="Pending")
    worker = ReportWorker(ctx)
    job = worker.store.take()
    assert recover(ctx, job)
    ctx.task_store.update_task(task["id"], {"status": "cancelled"})
    asyncio.run(worker.process(job))
    assert supervision.rows(ctx, reports)[0]["state"] == "skipped"


def test_workflow_approval_stays_with_owner(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        project = bot(client, project, taskRecoveryMode="autonomous")
        payload["workflowSteps"][0]["requiresApproval"] = True
        task, _ = task_workflow(client, project, payload)
        start_task(client, task)
        tick(ctx)
        assert not take(ctx.registry, node)
        assert ctx.task_store.get_task_record(task["id"])["status"] == "waiting_for_human"
        [suggestion] = activity(ctx, task)
        assert "approval" in suggestion["message"].lower()
        assert not decisions(ctx, project)


def test_supervised_retry_keeps_its_private_update(setup_env):
    ctx, project, task = supervision.private_task(setup_env)
    bot(setup_env[1], project, taskRecoveryMode="autonomous")
    ctx.task_store.update_task(task["id"], {"status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="agent_offline", message="Offline")
    tick(ctx)
    [report] = supervision.rows(ctx, reports)
    assert "Retry queued" in report["body"]


def test_failed_agent_exit_preserves_owner_control(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        project = bot(client, project, taskRecoveryMode="autonomous", taskUpdatesEnabled=True)
        task = client.post("/api/v1/tasks", json={"title": "Investigate", "projectId": project["id"],
                                                "assignedAgentId": payload["memberAgentIds"][0]}).json()
        start_task(client, task)
        [command] = take(ctx.registry, node)
        finish(ctx.registry, node, command, {}, type="run.failed", exitCode=42, error="Private log", roundResult=None)
        tick(ctx)
        assert not take(ctx.registry, node)
        [note] = activity(ctx, task)
        assert note["recoveryAction"] == "suggest"
        assert "exit code 42" in note["message"]
        assert "Private log" not in note["message"]
        assert len([row for row in supervision.rows(ctx, reports) if row["body"]]) == 1


@pytest.mark.parametrize("status, attempts, expected", [
    ("failed", 3, "Verification failed"), ("error", 1, "check could not run"),
])
def test_task_verification_recovery_stops_at_owner_gate(monkeypatch, status, attempts, expected):
    from test_project_predefined_workflows import saved_project_task
    from test_task_verification import CHECK
    from test_unified_workflows import unified_world

    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        ctx.registry.register({**node, "protocolVersion": 1, "sandboxId": node["id"], "token": "token_node_here",
                               "sandboxMode": "boxlite", "supportedAgents": ["codex", "claude"],
                               "capabilities": [*node["capabilities"], "work-results", "task-verification"]})
        for agent, role in zip(payload["memberAgentIds"], ["implementer", "reviewer"], strict=True):
            assert client.patch(f"/api/v1/agents/{agent}", json={"defaultRole": role}).is_success
        project = bot(client, project, taskRecoveryMode="autonomous")
        task = saved_project_task(app, client, project, "preset:build_review")
        ctx.task_store.update_task(task["id"], {"verificationCheck": CHECK})
        start_task(client, task)
        for index in range(attempts):
            [builder] = take(ctx.registry, node)
            finish(ctx.registry, node, builder, {})
            [reviewer] = take(ctx.registry, node)
            result = {"check": CHECK, "status": status, "candidateCommit": str(index + 1) * 40, "output": status}
            finish(ctx.registry, node, reviewer, {}, verificationResult=result)
            tick(ctx)
        assert not take(ctx.registry, node)
        [note] = activity(ctx, task)
        assert expected in note["message"]
        assert ctx.task_store.get_task_record(task["id"])["status"] == "waiting_for_human"


def test_owner_retry_of_one_blocked_step_does_not_retry_another(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        node = configure(app, node, payload)
        project = bot(client, project, taskRecoveryMode="autonomous")
        task, _ = task_workflow(client, project, payload, permissionMode="ask")
        session = start_task(client, task)
        first, sibling = take(ctx.registry, node)
        finish(ctx.registry, node, sibling, {})
        finish(ctx.registry, node, first, {})
        current = ctx.session_store.get_session(session["id"])
        response = client.post(f"/api/v1/threads/{session['id']}/workflow-decisions", json=decision(current, "retry"))
        assert response.is_success
        tick(ctx)
        commands = take(ctx.registry, node)
        assert len(commands) == 1
        assert all(item["recoveryAction"] == "suggest" for item in activity(ctx, task))


@pytest.mark.parametrize("change", ["thread_yolo", "delayed_yolo", "preflight"])
def test_retry_requires_observed_execution_and_current_permissions(monkeypatch, change):
    from relay.daemon_registry.workflow import admission
    from test_workflow_progression import take as poll

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        ctx = app.state.context
        node = configure(app, node, payload)
        project = bot(client, project, taskRecoveryMode="autonomous")
        task, _ = task_workflow(client, project, payload, permissionMode="ask")
        session = start_task(client, task)
        sid = session["id"]
        if change == "preflight":
            first, _ = poll(ctx.registry, node)
            ctx.registry.handle_event(node["id"], {
                "type": "run.failed", "commandId": first["id"], "exitCode": 1, "error": "Invalid workspace subpath",
                **{key: first[key] for key in ("leaseId", "agent", "sessionId", "runId")},
            }, "token_node_here")
            run = ctx.session_store.get_session_header(sid)["workflowRuns"][-1]
            assert run["parallelDelivery"][first["assignmentId"]] == "queued"
            assert not run["attemptResults"][-1].get("observedExit")
            tick(ctx)
        else:
            first, sibling = take(ctx.registry, node)
            finish(ctx.registry, node, sibling, {"Design": "keep"})
            finish(ctx.registry, node, first, {})
            if change == "delayed_yolo":
                with monkeypatch.context() as patch:
                    patch.setattr(admission, "node_accepts_run", lambda *_args, **_kwargs: False)
                    tick(ctx)
                    assert not poll(ctx.registry, node)
                    assert activity(ctx, task)[0]["recoveryAction"] == "retry"
            assert client.put(f"/api/v1/threads/{sid}/permission-mode", json={"mode": "yolo"}).is_success
            if change == "delayed_yolo":
                ctx.registry.admit_workflow_first_step(sid)
            else:
                tick(ctx)
        assert not poll(ctx.registry, node)
        assert ctx.task_store.get_task_record(task["id"])["status"] == "blocked"
        if change != "delayed_yolo":
            assert [item["recoveryAction"] for item in activity(ctx, task)] == ["suggest"]


@pytest.mark.parametrize("legacy", ["agent_offline", "configuration_pending", "dispatch_failed"])
def test_legacy_scheduler_cleanup_never_revives_a_failed_task(setup_env, legacy):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    task = ctx.task_store.create_task({"title": "Old dispatch", "projectId": project["id"],
        "ownerUserId": project["ownerUserId"], "status": "assigned"})
    if legacy == "dispatch_failed":
        ctx.task_store.record_dispatch_outcome(task["id"], "queued", code=legacy)
    else:
        ctx.task_store.record_dispatch_retry(task["id"], failure_count=1, next_attempt_at="2000-01-01T00:00:00Z",
                                             code=legacy)
    bot(client, project, taskRecoveryMode="autonomous", taskUpdatesEnabled=True)
    asyncio.run(app.state.task_scheduler.tick())
    assert ctx.task_store.get_task_record(task["id"])["status"] == "blocked"
    tick(ctx)
    assert ctx.task_store.get_task_record(task["id"])["status"] == "blocked"
    assert not activity(ctx, task)
    assert supervision.rows(ctx, reports)[0]["body"]


@pytest.mark.parametrize("change", ["notify", "rename", "notify_after_recovery", "rename_after_recovery", "cancel"])
def test_recovery_and_private_notice_have_separate_guards(setup_env, change):
    from relay.api.chat.task_recovery import recover

    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskRecoveryMode="assisted", taskUpdatesEnabled=True)
    task = ctx.task_store.create_task({"title": "Work", "projectId": project["id"],
        "ownerUserId": project["ownerUserId"], "status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="agent_disabled", message="Disabled")
    worker = ReportWorker(ctx)
    job = worker.store.take()
    if change.endswith("_after_recovery"):
        assert recover(ctx, job)
    if change.startswith("notify"):
        bot(client, project, taskRecoveryMode="notify")
    elif change.startswith("rename"):
        ctx.task_store.update_task(task["id"], {"title": "Renamed"})
    else:
        ctx.task_store.update_task(task["id"], {"status": "cancelled"})
    asyncio.run(worker.process(job))
    [report] = supervision.rows(ctx, reports)
    if change == "cancel":
        assert report["state"] == "skipped" and not report["body"]
        return
    assert report["body"] and "Task blocked" in report["body"]
    if change.startswith("notify"):
        assert "retry" not in report["body"].lower()
    else:
        assert "Renamed" in report["body"]
    assert len(activity(ctx, task)) == int(change.endswith("_after_recovery"))


def test_notify_only_is_factual_on_supervised_failure(setup_env):
    ctx, project, task = supervision.private_task(setup_env)
    bot(setup_env[1], project, taskRecoveryMode="notify")
    ctx.task_store.update_task(task["id"], {"status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="agent_disabled", message="Disabled")
    tick(ctx)
    [report] = supervision.rows(ctx, reports)
    assert "Task blocked" in report["body"]
    assert "retry" not in report["body"].lower() and "reassign" not in report["body"].lower()
    assert not activity(ctx, task)
    [watch] = supervision.rows(ctx, inbox)
    assert not watch["advice"]


def test_same_lease_replay_before_delivery_is_idempotent(setup_env):
    from relay.api.chat.task_recovery import recover

    ctx, _, task = supervision.private_task(setup_env)
    ctx.task_store.update_task(task["id"], {"status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="agent_disabled", message="Disabled")
    worker = ReportWorker(ctx)
    job = worker.store.take()
    stale = dict(job)
    assert recover(ctx, job)
    asyncio.run(worker.process(stale))
    asyncio.run(worker.process(job))
    assert len(activity(ctx, task)) == 1
    assert len(decisions(ctx, ctx.project_store.get_project(task["projectId"]))) == 1
    [report] = supervision.rows(ctx, reports)
    assert report["body"]
    thread = ctx.session_store.get_session(report["thread"])
    assert len([e for e in thread["events"] if e.get("reportId") == job["id"]]) == 1


@pytest.mark.parametrize("kind", ["question", "approval", "budget", "check"])
def test_decision_notices_are_independent_of_private_updates_and_do_not_duplicate_prompts(setup_env, kind):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskUpdatesEnabled=False)
    task = ctx.task_store.create_task({"title": "Check release", "projectId": project["id"],
                                       "ownerUserId": project["ownerUserId"]})
    sid = client.post(f"/api/v1/projects/{project['id']}/manager/conversation").json()["threadId"]
    ctx.task_store.update_task(task["id"], {
        "status": "waiting_for_human", "statusSessionId": sid,
        "statusRequest": {"kind": kind, "questionId": "ask", "inputQuestion": "Untrusted private question"},
    })
    tick(ctx)
    tick(ctx)
    [notice] = client.get("/api/v1/notifications").json()["notifications"]
    expected = {"question": "question_requested", "approval": "approval_requested"}.get(kind, "project_task_decision")
    assert notice["kind"] == expected
    assert "Untrusted" not in str(notice)
    assert not any(row["body"] for row in supervision.rows(ctx, reports))
    response = client.put("/api/v1/notifications/preferences", json={"mutedKinds": ["project_task_decision"]})
    assert response.status_code == 400
    assert client.get("/api/v1/notifications").json()["unreadCount"] == 1


def test_notify_only_without_private_updates_escalates_only_automatic_blocks(setup_env):
    app, client, _, project, *_ = setup_env
    ctx = app.state.context
    project = bot(client, project, taskRecoveryMode="notify", taskUpdatesEnabled=False)
    task = ctx.task_store.create_task({"title": "Build", "projectId": project["id"],
                                       "ownerUserId": project["ownerUserId"]})
    ctx.task_store.update_task(task["id"], {"status": "blocked", "actorUserId": project["ownerUserId"]})
    tick(ctx)
    assert not decisions(ctx, project)
    ctx.task_store.update_task(task["id"], {"status": "assigned"})
    record_dispatch_failure(ctx.task_store, task, code="agent_offline", message="Offline")
    tick(ctx)
    assert len(decisions(ctx, project)) == 1
    assert not activity(ctx, task)
    assert not any(row["body"] for row in supervision.rows(ctx, reports))
