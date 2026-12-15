"""Dispatch failures explain themselves without overriding admitted work."""

import asyncio
from types import SimpleNamespace
from uuid import uuid4

import pytest

from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from store_fixtures import make_agent_placement_store
from store_fixtures import make_agent_store
from store_fixtures import make_daemon_store
from relay.persistence.project.store import DatabaseProjectStore
from relay.core.computer_identity import computer_id
from store_fixtures import make_session_store
from store_fixtures import make_task_store
from relay.tasks.dispatch_failure import record_dispatch_failure
from relay.tasks.dispatch import start_task_on_ready_node
from relay.tasks.scheduler import TaskScheduler

from issue_projects import PROJECT_CAPABILITY, project_for


@pytest.fixture
def execution(tmp_path):
    tasks = make_task_store(tmp_path)
    sessions = make_session_store(tmp_path)
    projects = DatabaseProjectStore(f"sqlite:///{tmp_path}/projects.db", create_schema=True)
    registry = DaemonNodeRegistry(
        sessions, make_daemon_store(tmp_path), task_store=tasks, project_store=projects,
    )
    node = registry.register(
        {
            "sandboxId": "node",
            "userId": "alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
            "status": "ready",
        },
        "ui_token",
    )
    agents = make_agent_store(tmp_path)
    placements = make_agent_placement_store(tmp_path)
    agent = agents.create_agent(
        "alice",
        {
            "displayName": "Builder",
            "executorKind": "codex",
            "defaultRole": "implementer",
        },
    )
    placements.create_placement(agent, "node")
    backend = ServerDaemonNodeBackend(
        registry, agent_store=agents, agent_placement_store=placements
    )
    project = project_for(projects, "alice", node, [agent["id"]])
    task = tasks.create_task(
        {
            "title": "Deliver work",
            "assignedAgent": "codex",
            "assignedAgentId": agent["id"],
            "assigneeUserId": "alice",
            "ownerUserId": "alice",
            "projectId": project["id"],
            "status": "assigned",
        }
    )
    ctx = SimpleNamespace(
        task_store=tasks,
        session_store=sessions,
        registry=registry,
        backend=backend,
        agent_store=agents,
        agent_placement_store=placements,
        team_store=None,
        project_store=projects,
        managed_node_store=None,
    )
    return ctx, task, agent


def scheduler(ctx):
    return TaskScheduler(
        task_store=ctx.task_store,
        registry=ctx.registry,
        backend=ctx.backend,
        team_store=ctx.team_store,
        project_store=ctx.project_store,
    )


@pytest.mark.parametrize("source", ["manual", "scheduler"])
@pytest.mark.parametrize("assignment", ["team", "project"])
def test_missing_assignment_records_actionable_blocker(
    execution, tmp_path, source, assignment
):
    ctx, original, _ = execution
    # Keep only the task under test in the dispatch queue.
    ctx.task_store.update_task(original["id"], {"status": "backlog"})
    # A stale Team assignment survives only on standalone work: Project Tasks
    # never name a Team. Both kinds still owe an actionable blocker.
    fields = (
        {
            "computerId": computer_id(ctx.registry.get("node")),
            "assignedTeamId": str(uuid4()),
        }
        if assignment == "team"
        else {"projectId": str(uuid4())}
    )
    task = ctx.task_store.create_task(
        {
            "title": "Missing assignment",
            "status": "assigned",
            "assigneeUserId": "alice",
            "ownerUserId": "alice",
            **fields,
        }
    )
    if source == "manual":
        asyncio.run(
            start_task_on_ready_node(
                ctx, task, {"userId": "alice", "isAdmin": False}
            )
        )
    else:
        asyncio.run(scheduler(ctx).tick())
    blocked = ctx.task_store.get_task(task["id"])
    assert blocked["status"] == "blocked"
    assert f"{assignment}_not_found" in blocked["blockerReason"]
    assert blocked["blockerReason"] == blocked["dispatchOutcome"]["message"]


@pytest.mark.parametrize("source", ["manual", "scheduler"])
def test_disabled_agent_records_actionable_blocker(execution, source):
    ctx, task, agent = execution
    ctx.agent_store.update_agent(agent["id"], {"enabled": False})
    if source == "manual":
        asyncio.run(
            start_task_on_ready_node(
                ctx, task, {"userId": "alice", "isAdmin": False}
            )
        )
    else:
        asyncio.run(scheduler(ctx).tick())
    blocked = ctx.task_store.get_task(task["id"])
    assert blocked["status"] == "blocked"
    assert blocked["blockerReason"] == "Agent Builder is disabled."
    assert blocked["blockerReason"] == blocked["dispatchOutcome"]["message"]


def test_first_dispatch_failure_records_actionable_blocker(execution):
    ctx, task, _ = execution
    blocked = record_dispatch_failure(
        ctx.task_store,
        task,
        code="capacity_exhausted",
        message="Node is full",
    )
    assert blocked["status"] == "blocked"
    assert blocked["dispatchOutcome"]["code"] == "capacity_exhausted"
    assert "Node is full" in blocked["blockerReason"]


@pytest.mark.parametrize("admission", ["claim", "request"])
def test_scheduler_leaves_admitted_work_untouched(execution, admission):
    ctx, task, agent = execution
    if admission == "claim":
        ctx.task_store.claim_task_for_dispatch(task["id"], "codex")
    else:
        asyncio.run(
            start_task_on_ready_node(
                ctx, task, {"userId": "alice", "isAdmin": False}
            )
        )
        assert ctx.registry.daemon_store.active_run_request_for_task(task["id"])
    ctx.agent_store.update_agent(agent["id"], {"enabled": False})
    before = ctx.task_store.get_task(task["id"])
    result = asyncio.run(scheduler(ctx).tick())
    assert result.dispatched == 0
    assert ctx.task_store.get_task(task["id"]) == before


def test_scheduler_waits_for_daemon_execution_and_does_not_redispatch(execution):
    ctx, task, _ = execution
    runner = scheduler(ctx)
    assert asyncio.run(runner.tick()).dispatched == 1
    queued = ctx.task_store.get_task(task["id"])
    assert queued["status"] == queued["workflowStage"] == "assigned"
    [session_id] = queued["linkedSessionIds"]
    assert ctx.session_store.get_session(session_id)["agentRuns"] == []
    assert asyncio.run(runner.tick()).dispatched == 0
    [command] = ctx.registry.take_commands("node", "node_token")
    ctx.registry.handle_event(
        "node",
        {
            "type": "run.executing",
            "commandId": command["id"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": command["agent"],
            **({"leaseId": command["leaseId"]} if command.get("leaseId") else {}),
        },
        "node_token",
    )
    running = ctx.task_store.get_task(task["id"])
    assert running["status"] == running["workflowStage"] == "running"


def test_disabled_executor_does_not_retain_dispatch_claim(execution):
    ctx, task, _ = execution
    ctx.registry.set_disabled_agents("node", ["codex"])
    assert asyncio.run(scheduler(ctx).tick()).dispatched == 0
    current = ctx.task_store.get_task(task["id"])
    assert not current.get("dispatchClaim")
    assert current["dispatchOutcome"]["code"] == "agent_offline"
    ctx.registry.set_disabled_agents("node", [])
    assert asyncio.run(scheduler(ctx).tick()).dispatched == 1


def test_executor_disabled_after_routing_releases_known_rejected_claim(execution, monkeypatch):
    ctx, task, _ = execution
    original = ctx.backend.run
    async def disable_then_admit(*args, **kwargs):
        ctx.registry.set_disabled_agents("node", ["codex"])
        return await original(*args, **kwargs)
    monkeypatch.setattr(ctx.backend, "run", disable_then_admit)
    assert asyncio.run(scheduler(ctx).tick()).dispatched == 0
    current = ctx.task_store.get_task(task["id"])
    assert not current.get("dispatchClaim")
    assert not ctx.registry.daemon_store.active_run_request_for_task(task["id"])
    assert current["dispatchOutcome"]["code"] == "agent_offline"


@pytest.mark.parametrize("source", ["manual", "scheduler"])
@pytest.mark.parametrize("code", ["capacity_exhausted", "dispatch_failed"])
def test_failed_dispatch_requires_manual_retry(execution, monkeypatch, source, code):
    ctx, task, _ = execution
    original = ctx.backend.run
    calls = []

    async def fail(*args, **kwargs):
        calls.append(args)
        raise ValueError(f"{code}: fixture rejection")

    monkeypatch.setattr(ctx.backend, "run", fail)
    if source == "manual":
        result = asyncio.run(start_task_on_ready_node(
            ctx, task, {"userId": "alice", "isAdmin": False}
        ))
        assert result["dispatch"]["state"] == "rejected"
    else:
        asyncio.run(scheduler(ctx).tick())
    blocked = ctx.task_store.get_task(task["id"])
    assert blocked["status"] == "blocked"
    assert blocked["dispatchOutcome"]["code"] == code
    assert "manually" in blocked["blockerReason"]
    assert "dispatchRetry" not in blocked
    # Even a new scheduler must not dispatch it again.
    for _ in range(3):
        asyncio.run(scheduler(ctx).tick())
    assert len(calls) == 1
    monkeypatch.setattr(ctx.backend, "run", original)
    if code != "dispatch_failed":
        ctx.task_store.update_task(task["id"], {"status": "assigned"})
        result = asyncio.run(start_task_on_ready_node(
            ctx, ctx.task_store.get_task(task["id"]),
            {"userId": "alice", "isAdmin": False}
        ))
        assert result["dispatch"]["state"] == "started"


@pytest.mark.parametrize("legacy", ["deadline", "ambiguous"])
def test_scheduler_does_not_revive_old_failed_attempts(execution, monkeypatch, legacy):
    ctx, task, _ = execution
    if legacy == "deadline":
        ctx.task_store.record_dispatch_retry(
            task["id"], failure_count=1, next_attempt_at="2000-01-01T00:00:00Z",
            code="capacity_exhausted", message="Node is full",
        )
    else:
        ctx.task_store.record_dispatch_outcome(
            task["id"], "queued",
            code="task_wip_limit" if legacy == "wip" else "dispatch_failed",
            message="Previous attempt failed",
        )

    async def unexpected_run(*args, **kwargs):
        pytest.fail("a historical failure must not be dispatched automatically")

    monkeypatch.setattr(ctx.backend, "run", unexpected_run)
    asyncio.run(scheduler(ctx).tick())
    blocked = ctx.task_store.get_task(task["id"])
    assert blocked["status"] == "blocked"
    assert "dispatchRetry" not in blocked
    asyncio.run(scheduler(ctx).tick())


@pytest.mark.parametrize("source", ["manual", "scheduler"])
def test_wip_wait_is_queued_without_creating_threads_and_resumes(execution, monkeypatch, source):
    ctx, task, _ = execution
    monkeypatch.setenv("RELAY_TASK_WIP_LIMIT", "1")
    occupied = ctx.task_store.create_task({
        "title": "Already in progress", "status": "running",
        "assigneeUserId": "alice", "acceptancePolicy": "human",
    })
    for _ in range(3):
        if source == "manual":
            result = asyncio.run(start_task_on_ready_node(
                ctx, ctx.task_store.get_task(task["id"]),
                {"userId": "alice", "isAdmin": False},
            ))
            assert result["dispatch"]["state"] == "queued"
        else:
            asyncio.run(scheduler(ctx).tick())
        queued = ctx.task_store.get_task(task["id"])
        assert queued["status"] == "queued"
        assert queued["workflowStage"] == "queued"
        assert queued["dispatchOutcome"]["code"] == "task_wip_limit"
        assert not queued.get("startedAt")
        assert not queued.get("linkedSessionIds")
    ctx.task_store.update_task(occupied["id"], {"status": "review"})
    asyncio.run(scheduler(ctx).tick())
    resumed = ctx.task_store.get_task(task["id"])
    assert resumed["dispatchOutcome"]["state"] == "started"
    assert len(resumed["linkedSessionIds"]) == 1


@pytest.mark.parametrize("source", ["manual", "scheduler"])
def test_atomic_wip_refusal_after_preflight_still_queues(execution, monkeypatch, source):
    ctx, task, _ = execution
    original = ctx.backend.run
    async def lost_race(*args, **kwargs):
        raise ValueError("task_wip_limit: another start acquired the last slot")
    monkeypatch.setattr(ctx.backend, "run", lost_race)
    if source == "manual":
        result = asyncio.run(start_task_on_ready_node(ctx, task, {"userId": "alice", "isAdmin": False}))
        assert result["dispatch"]["state"] == "queued"
    else:
        asyncio.run(scheduler(ctx).tick())
    queued = ctx.task_store.get_task(task["id"])
    assert queued["status"] == "queued"
    assert queued["dispatchOutcome"]["code"] == "task_wip_limit"
    assert "dispatchClaim" not in queued
    monkeypatch.setattr(ctx.backend, "run", original)
    asyncio.run(scheduler(ctx).tick())
    assert ctx.task_store.get_task(task["id"])["dispatchOutcome"]["state"] == "started"


@pytest.mark.parametrize("legacy", ["ambiguous", "retry"])
def test_capacity_wait_does_not_erase_a_genuine_previous_failure(execution, monkeypatch, legacy):
    ctx, task, _ = execution
    monkeypatch.setenv("RELAY_TASK_WIP_LIMIT", "1")
    ctx.task_store.create_task({"title": "At capacity", "status": "running", "ownerUserId": "alice"})
    if legacy == "ambiguous":
        ctx.task_store.record_dispatch_outcome(task["id"], "queued", code="dispatch_failed", message="Acceptance unknown")
    else:
        ctx.task_store.record_dispatch_retry(task["id"], failure_count=1, next_attempt_at="2000-01-01T00:00:00Z", code="capacity_exhausted", message="Real dispatch failed")
    asyncio.run(scheduler(ctx).tick())
    blocked = ctx.task_store.get_task(task["id"])
    assert blocked["status"] == "blocked"
    assert blocked["dispatchOutcome"]["code"] != "task_wip_limit"


def test_stale_capacity_preflight_cannot_overwrite_admitted_work(execution):
    from relay.persistence.events import relay_task_event
    ctx, stale, _ = execution
    admitted = ctx.task_store.append_event(stale["id"], relay_task_event("task.execution.claimed", stale["id"], {"requestId": "accepted", "expectedRevision": 0}))
    record_dispatch_failure(ctx.task_store, stale, code="task_wip_limit", message="Stale preflight")
    assert ctx.task_store.get_task(stale["id"])["status"] == admitted["status"]
