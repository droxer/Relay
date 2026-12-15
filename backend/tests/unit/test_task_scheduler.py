from __future__ import annotations

import asyncio
from datetime import date, datetime, UTC
from tempfile import TemporaryDirectory
from types import SimpleNamespace

import pytest
from relay.core.computer_identity import computer_id
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from store_fixtures import make_agent_placement_store
from store_fixtures import make_daemon_store
from store_fixtures import make_managed_node_store
from store_fixtures import make_agent_store
from relay.persistence.automation.store import DatabaseAutomationStore
from relay.persistence.project.store import DatabaseProjectStore
from relay.persistence.session.store import DatabaseSessionStore
from store_fixtures import make_session_store
from relay.persistence.task.store import DatabaseTaskStore
from store_fixtures import make_task_store
from store_fixtures import make_team_store
from relay.automations.service import AutomationService
from relay.tasks.scheduler import SchedulerTickResult, TaskScheduler
from relay.tasks.placement import materialize_legacy_agent_assignment

from issue_projects import PROJECT_CAPABILITY, project_for


# Work outside a project never runs (tasks/issue_triage.py), except a
# routine's own runs: a routine names its agent or team. These tests exercise
# the scheduler's projectless agent and team branches, so their work is a
# routine run — the one kind of projectless work those branches still serve.
ROUTINE_RUN = {"sourceRoutineId": "routine_nightly"}
# Tuesday 2026-10-13, just past a 09:00 UTC slot.
SLOT_NOW = datetime(2026, 10, 13, 9, 0, 5, tzinfo=UTC)
DAILY_9_UTC = [{"kind": "schedule", "schedule": {"timezone": "UTC", "repeat": {"every": "day", "at": "09:00"}}}]


def _database_stores(root: str):
    """Automations run only on the database stores (the automation store has
    no file twin), so the tests that fire one use SQLite."""
    url = f"sqlite:///{root}/relay.db"
    return (
        DatabaseSessionStore(url, create_schema=True),
        DatabaseTaskStore(url, create_schema=True),
        DatabaseAutomationStore(url, create_schema=True),
    )


def _automation_service(session_store, task_store, automation_store) -> AutomationService:
    return AutomationService(
        task_store=task_store,
        session_store=session_store,
        automation_store=automation_store,
        project_store=None,
        max_runs_per_hour=6,
        batch=200,
    )


def _logical_backend(
    root: str,
    registry,
    *node_ids: str,
    instructions: str | None = None,
):
    agent_store = make_agent_store(root)
    placement_store = make_agent_placement_store(root)
    payload = {
        "displayName": "Builder",
        "executorKind": "codex",
        "defaultRole": "implementer",
    }
    if instructions:
        payload["instructions"] = instructions
    agent = agent_store.create_agent("alice", payload)
    for node_id in node_ids:
        placement_store.create_placement(agent, node_id)
    return (
        ServerDaemonNodeBackend(
            registry,
            agent_store=agent_store,
            agent_placement_store=placement_store,
        ),
        agent,
    )


@pytest.mark.parametrize("completed_before_return", [False, True])
def test_scheduler_dispatches_assigned_task_to_ready_node(completed_before_return) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            personality = "Be a careful release engineer who verifies every change."
            backend, agent = _logical_backend(
                root,
                registry,
                "sbx_alice",
                instructions=personality,
            )
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Ship scheduled backlog",
                    "description": "Run automatically.",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            )
            if completed_before_return:
                original_run = backend.run

                async def delayed_run(*args, **kwargs):
                    session = await original_run(*args, **kwargs)
                    task_store.update_task(task["id"], {"status": "done"})
                    return session

                backend.run = delayed_run

            result = await scheduler.tick()

            assert result.dispatched == 1
            updated = task_store.get_task(task["id"])
            assert updated["status"] == ("done" if completed_before_return else "assigned")
            assert updated["linkedSessionIds"]
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["type"] == "run.start"
            assert command["agent"] == "codex"
            assert command["taskGoal"] == "Ship scheduled backlog\n\nRun automatically."
            assert command["state"]["agent_instructions"] == personality
            assert command["delivery"]["type"] == "assignment-attempt"
            [session_id] = updated["linkedSessionIds"]
            [manifest] = session_store.get_session(session_id)["collaborationRounds"]
            assert manifest["source"] == "task"
            assert manifest["workGraph"]["items"][0]["ownerAgentId"] == agent["id"]

    asyncio.run(run_flow())


def test_scheduler_fires_a_due_v2_schedule_and_dispatches_one_run() -> None:
    """Spec §5: clock → pending → firing → dispatch in one scheduler tick."""

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, task_store, automation_store = _database_stores(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            backend, agent = _logical_backend(root, registry, "sbx_alice")
            runs = []
            original_run = backend.run

            async def counting_run(*args, **kwargs):
                runs.append(args)
                return await original_run(*args, **kwargs)

            backend.run = counting_run
            weekdays_9 = [{"kind": "schedule", "schedule": {
                "timezone": "UTC", "repeat": {"every": "weekday", "at": "09:00"}}}]
            routine = task_store.create_task(
                {
                    "title": "Standup digest",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "ownerUserId": "alice",
                    "assigneeUserId": "alice",
                    "isRoutine": True,
                    "routineTriggers": weekdays_9,
                    "routineState": "active",
                    "routineNextRunAt": "2026-10-13T09:00:00+00:00",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                automations=_automation_service(session_store, task_store, automation_store),
                now=lambda: SLOT_NOW,
            )

            result = await scheduler.tick()

            assert result.fired == 1
            assert result.dispatched == 1
            assert len(runs) == 1
            updated = task_store.get_task(routine["id"])
            assert updated["routineNextRunAt"] == "2026-10-14T09:00:00+00:00"
            [occurrence_id] = updated["occurrenceIds"]
            occurrence = task_store.get_task(occurrence_id)
            assert occurrence["routineTriggerKind"] == "schedule"
            assert occurrence["scheduledFor"] == "2026-10-13"
            assert "Schedule: Weekdays at 09:00 (UTC)" in occurrence["description"]
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["type"] == "run.start"
            assert command["logicalAgentId"] == agent["id"]
            assert automation_store.get_state(routine["id"])["pending"] is False

    asyncio.run(run_flow())


def test_scheduler_dispatches_the_task_layout_to_a_capable_node() -> None:
    """The scheduler resolves the run's workspace layout the same way
    ``TaskDispatcher`` does: against the node it actually dispatched to, not
    a hardcoded default. A node that advertises ``task-workspaces`` gets the
    task's durable directory rather than the legacy per-thread one — for a
    routine run, nested under its routine.
    """

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "task-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            backend, agent = _logical_backend(root, registry, "sbx_alice")
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Ship scheduled backlog",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            )

            result = await scheduler.tick()

            assert result.dispatched == 1
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["workspaceLayout"] == "task"
            assert command["workspaceSubpath"] == f"tasks/routine_nightly/{task['id']}"

    asyncio.run(run_flow())


def test_scheduler_dispatches_when_user_owns_multiple_computers() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            for suffix in ("one", "two"):
                registry.register(
                    {
                        "sandboxId": f"sbx_alice_{suffix}",
                        "userId": "alice",
                        "token": f"node_token_{suffix}",
                        "workspacePath": f"/workspace/alice/{suffix}",
                        "protocolVersion": 1,
                        "supportedAgents": ["codex"],
                        "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                        "status": "ready",
                    },
                    "ui_token",
                )
            backend, agent = _logical_backend(
                root, registry, "sbx_alice_one", "sbx_alice_two"
            )
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Runs on either computer",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            )

            result = await scheduler.tick()

            assert result.dispatched == 1
            assert task_store.get_task(task["id"])["status"] == "assigned"
            commands = [
                command
                for suffix in ("one", "two")
                for command in registry.take_commands(
                    f"sbx_alice_{suffix}", f"node_token_{suffix}"
                )
                if command["type"] == "run.start"
            ]
            assert len(commands) == 1

    asyncio.run(run_flow())


def test_scheduler_claim_fences_the_resolved_logical_assignment() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            backend, original_agent = _logical_backend(root, registry, "sbx_alice")
            replacement_agent = backend.agent_store.create_agent(
                "alice",
                {
                    "displayName": "Replacement",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                },
            )
            backend.agent_placement_store.create_placement(
                replacement_agent, "sbx_alice"
            )
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Fence the selected agent",
                    "assignedAgent": "codex",
                    "assignedAgentId": original_agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            original_claim = task_store.claim_task_for_dispatch

            def reassign_before_claim(
                task_id,
                agent,
                message=None,
                *,
                expected_assignment=None,
            ):
                task_store.update_task(
                    task_id,
                    {
                        "assignedAgent": "codex",
                        "assignedAgentId": replacement_agent["id"],
                        "assignedTeamId": None,
                    },
                )
                if expected_assignment is None:
                    return original_claim(task_id, agent, message)
                return original_claim(
                    task_id,
                    agent,
                    message,
                    expected_assignment=expected_assignment,
                )

            task_store.claim_task_for_dispatch = reassign_before_claim
            scheduler = TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            )

            result = await scheduler.tick()

            assert result.dispatched == 0
            assert registry.take_commands("sbx_alice", "node_token") == []
            updated = task_store.get_task(task["id"])
            assert updated["assignedAgentId"] == replacement_agent["id"]
            assert "dispatchClaim" not in updated

    asyncio.run(run_flow())


def test_scheduler_requests_managed_capacity_once_when_no_node_is_ready() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            managed_nodes = make_managed_node_store(root)
            backend, agent = _logical_backend(root, registry)
            task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Needs managed capacity",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                managed_node_store=managed_nodes,
            )

            first = await scheduler.tick()
            second = await scheduler.tick()

            assert first.dispatched == 0
            assert first.skipped == 1
            assert second.dispatched == 0
            assert len(managed_nodes.list_nodes()) == 1
            [node] = managed_nodes.list_nodes()
            assert node["userId"] == "alice"
            assert node["desiredState"] == "running"

    asyncio.run(run_flow())


def test_scheduler_waits_for_an_user_device_node_regardless_of_sandbox_mode() -> (
    None
):
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            registry.provision_pending(
                "alice",
                "/Users/alice/workspace",
                sandbox_mode="boxlite",
                node_location="user-device",
            )
            managed_nodes = make_managed_node_store(root)
            backend, agent = _logical_backend(root, registry)
            task_store.create_task(
                {
                    "title": "Wait for Alice's computer",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            await TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                managed_node_store=managed_nodes,
            ).tick()

            assert managed_nodes.list_nodes() == []

    asyncio.run(run_flow())


def test_scheduler_falls_back_to_managed_after_local_node_is_removed() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            local_node, _ui_token, _node_token = registry.provision_pending(
                "alice", "/Users/alice/workspace", sandbox_mode="none"
            )
            registry.delete(local_node["id"])
            managed_nodes = make_managed_node_store(root)
            backend, agent = _logical_backend(root, registry)
            task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Continue after Alice disconnects local mode",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            await TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                managed_node_store=managed_nodes,
            ).tick()

            [managed] = managed_nodes.list_nodes()
            assert managed["userId"] == "alice"
            assert managed["desiredState"] == "running"

    asyncio.run(run_flow())


def test_scheduler_dispatches_task_by_logical_agent_placement() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            agent_store = make_agent_store(root)
            placement_store = make_agent_placement_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placement_store,
            )
            registry.register(
                {
                    "sandboxId": "node_builder",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            agent = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Builder",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                },
            )
            placement_store.create_placement(agent, "node_builder")
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Ship with Builder",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            result = await TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            ).tick()

            assert result.dispatched == 1
            [command] = registry.take_commands("node_builder", "node_token")
            assert command["logicalAgentId"] == agent["id"]
            assert task_store.get_task(task["id"])["assignedAgentId"] == agent["id"]

    asyncio.run(run_flow())


def test_scheduler_dispatches_by_priority_not_recency() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            backend, agent = _logical_backend(root, registry, "sbx_alice")
            high = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Older high priority",
                    "priority": "high",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            low = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Newer low priority",
                    "priority": "low",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            )

            result = await scheduler.tick()

            # The node has one exclusive slot, so only the high-priority task
            # runs even though the low-priority one was touched more recently.
            assert result.dispatched == 1
            assert task_store.get_task(high["id"])["status"] == "assigned"
            waiting = task_store.get_task(low["id"])
            assert waiting["status"] == "queued"
            assert waiting["dispatchOutcome"]["code"] == "capacity_exhausted"

    asyncio.run(run_flow())


def test_scheduler_blocks_after_first_failed_dispatch() -> None:
    class FailingBackend:
        def __init__(self) -> None:
            self.calls = 0

        async def run(self, node_id: str, request: dict) -> dict:
            self.calls += 1
            raise ValueError("capacity_exhausted: node is full")

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            routing_backend, agent = _logical_backend(root, registry, "sbx_alice")
            backend = FailingBackend()
            backend.agent_store = routing_backend.agent_store
            backend.agent_placement_store = routing_backend.agent_placement_store
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Keeps failing",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
            )

            first = await scheduler.tick()
            second = await scheduler.tick()

            assert first.dispatched == 0
            assert backend.calls == 1
            failed = task_store.get_task(task["id"])
            assert failed["status"] == "blocked"
            assert failed["assignedAgentId"] == agent["id"]
            assert "dispatchClaim" not in failed
            assert failed["dispatchOutcome"]["code"] == "capacity_exhausted"
            assert "dispatchRetry" not in failed
            assert second == SchedulerTickResult()
            assert backend.calls == 1

    asyncio.run(run_flow())


def test_scheduler_keeps_the_claim_on_ambiguous_dispatch_failure() -> None:
    """An unclassified failure may have been accepted by the daemon, so the
    claim is retained for reconciliation, but the task is blocked so lease
    expiry cannot trigger another automatic attempt."""

    class FailingBackend:
        def __init__(self) -> None:
            self.calls = 0

        async def run(self, node_id: str, request: dict) -> dict:
            self.calls += 1
            raise ValueError("dispatch rejected")

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            routing_backend, agent = _logical_backend(root, registry, "sbx_alice")
            backend = FailingBackend()
            backend.agent_store = routing_backend.agent_store
            backend.agent_placement_store = routing_backend.agent_placement_store
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Ambiguous failure",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            )

            first = await scheduler.tick()
            second = await scheduler.tick()

            assert first.dispatched == 0
            assert backend.calls == 1
            failed = task_store.get_task(task["id"])
            assert failed["status"] == "blocked"
            assert failed["dispatchClaim"]["id"]
            assert failed["dispatchOutcome"]["code"] == "dispatch_failed"
            assert "dispatchRetry" not in failed
            assert not [
                event
                for event in failed["events"]
                if event["type"] == "task.dispatch_retry"
            ]
            # A blocked task remains out of the automatic dispatch queue.
            assert second.dispatched == 0
            assert second.skipped == 0
            assert backend.calls == 1

    asyncio.run(run_flow())


def test_scheduler_uses_targeted_task_queue_queries() -> None:
    class QueryOnlyTaskStore:
        def __init__(self) -> None:
            self.dispatch_queries = 0

        def list_dispatchable_tasks(self, limit=None, *, after=None) -> list[dict]:
            self.dispatch_queries += 1
            return []

        def list_tasks(self) -> list[dict]:
            raise AssertionError("scheduler should use targeted queue queries")

    async def run_flow() -> None:
        store = QueryOnlyTaskStore()
        scheduler = TaskScheduler(
            task_store=store,
            registry=object(),
            backend=object(),
            today=lambda: date(2026, 6, 25),
        )

        result = await scheduler.tick()

        assert result.promoted == 0
        assert result.dispatched == 0
        assert result.skipped == 0
        assert store.dispatch_queries == 1

    asyncio.run(run_flow())


def test_scheduler_materializes_and_dispatches_legacy_assignment() -> None:
    """A legacy `assignedAgent` runtime task resolves to an already-declared
    agent for that runtime/computer pair; agents are no longer auto-created."""

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            node = registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            agent_store = make_agent_store(root)
            placement_store = make_agent_placement_store(root)
            declared = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Codex",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                    "computerId": computer_id(node),
                },
            )
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placement_store,
            )
            legacy = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Legacy executor task",
                    "assignedAgent": "codex",
                    "ownerUserId": "requester",
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            result = await TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            ).tick()

            assert result.dispatched == 1
            updated = task_store.get_task(legacy["id"])
            assert updated["assignedAgentId"] == declared["id"]
            commands = registry.take_commands("sbx_alice", "node_token")
            assert commands[0]["logicalAgentId"] == declared["id"]

    asyncio.run(run_flow())


def test_legacy_assignment_reuses_placement_after_runtime_replacement() -> None:
    """A placement is matched by the stable computerId, not the daemon node
    id, so a declared agent's placement survives a runtime re-registration
    under a new node id for the same computer — no duplicate is created."""
    with TemporaryDirectory() as root:
        agents = make_agent_store(root)
        placements = make_agent_placement_store(root)
        current = [
            {
                "id": "runtime_old",
                "userId": "alice",
                "workspaceId": "machine-1",
                "status": "ready",
                "agents": {"codex": "ready"},
            }
        ]
        registry = SimpleNamespace(
            daemon_store=SimpleNamespace(list_active_runs=list),
            list_ready=lambda: current,
            is_live=lambda _node_id: True,
            is_dispatchable=lambda _node_id: True,
        )
        task = {"assigneeUserId": "alice"}
        declared = agents.create_agent(
            "alice",
            {
                "displayName": "Codex",
                "executorKind": "codex",
                "defaultRole": "implementer",
                "computerId": "device:alice:machine-1",
            },
        )

        first = materialize_legacy_agent_assignment(
            task,
            "codex",
            registry=registry,
            agent_store=agents,
            placement_store=placements,
        )
        assert first == {"agent": "codex", "agentId": declared["id"]}
        [original] = placements.list_placements(agent_id=first["agentId"])
        current[:] = [
            {
                **current[0],
                "id": "runtime_new",
            }
        ]

        second = materialize_legacy_agent_assignment(
            task,
            "codex",
            registry=registry,
            agent_store=agents,
            placement_store=placements,
        )

        assert second["agentId"] == first["agentId"]
        [preserved] = placements.list_placements(agent_id=first["agentId"])
        assert preserved["id"] == original["id"]
        assert preserved["daemonNodeId"] == "runtime_old"
        assert preserved["computerId"] == "device:alice:machine-1"


def test_scheduler_fires_legacy_routine_and_materializes_its_occurrence(monkeypatch) -> None:
    """A legacy routine (executor kind, no logical agent) seeds from its old
    next run date, fires on the first tick, and its occurrence gets the
    declared agent for the runtime/computer pair; nothing is auto-created."""
    monkeypatch.setenv("RELAY_TASK_SCHEDULER_TIMEZONE", "UTC")

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, task_store, automation_store = _database_stores(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            node = registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            agent_store = make_agent_store(root)
            placement_store = make_agent_placement_store(root)
            agent = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Codex",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                    "computerId": computer_id(node),
                },
            )
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placement_store,
            )
            routine = task_store.create_task(
                {
                    "title": "Legacy executor routine",
                    "assignedAgent": "codex",
                    "assigneeUserId": "alice",
                    "isRoutine": True,
                    "routineEnabled": True,
                    "routineCadence": "daily",
                    "routineNextRunDate": "2026-10-12",
                }
            )

            result = await TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                automations=_automation_service(session_store, task_store, automation_store),
                now=lambda: SLOT_NOW,
            ).tick()

            assert result.fired == 1
            assert result.dispatched == 1
            updated = task_store.get_task(routine["id"])
            assert updated["routineNextRunAt"] == "2026-10-14T00:00:00+00:00"
            occurrence = task_store.get_task(updated["occurrenceIds"][0])
            assert occurrence["assignedAgentId"] == agent["id"]
            assert occurrence["routineTriggerKind"] == "schedule"

    asyncio.run(run_flow())


def test_scheduler_routes_assignment_through_task_assignee() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            backend, agent = _logical_backend(root, registry, "sbx_alice")
            delegated = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Delegated work",
                    "assignedAgent": "codex",
                    "assignedAgentId": agent["id"],
                    "ownerUserId": "bob",
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            result = await TaskScheduler(
                task_store=task_store, registry=registry, backend=backend
            ).tick()

            assert result.dispatched == 1
            assert result.promoted == 0
            assert result.skipped == 0
            updated = task_store.get_task(delegated["id"])
            assert updated["status"] == "assigned"
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["logicalAgentId"] == agent["id"]

    asyncio.run(run_flow())


def test_scheduler_dispatches_all_team_members_lead_first() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex", "claude"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                    "status": "ready",
                    "maxConcurrentRuns": 2,
                },
                "ui_token",
            )
            agent_store = make_agent_store(root)
            placements = make_agent_placement_store(root)
            lead = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Lead",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                },
            )
            support = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Support",
                    "executorKind": "claude",
                    "defaultRole": "implementer",
                },
            )
            placements.create_placement(lead, "sbx_alice")
            placements.create_placement(support, "sbx_alice")
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placements,
            )
            teams = make_team_store(root)
            team = teams.create_team(
                "alice",
                {
                    "name": "Delivery",
                    "leadAgentId": lead["id"],
                    "memberAgentIds": [lead["id"], support["id"]],
                    "collaborationStyle": "lead_led",
                },
            )
            first = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Lead work",
                    "assignedTeamId": team["id"],
                    "ownerUserId": "requester",
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            scheduler = TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                team_store=teams,
            )

            result = await scheduler.tick()
            assert result.dispatched == 1
            [lead_command] = registry.take_commands("sbx_alice", "node_token")
            assert lead_command["logicalAgentId"] == lead["id"]
            assert lead_command["delivery"]["type"] == "assignment-attempt"
            assert task_store.get_task(first["id"])["status"] == "assigned"
            [session_id] = task_store.get_task(first["id"])["linkedSessionIds"]
            [manifest] = registry.store.get_session(session_id)["collaborationRounds"]
            assert manifest["teamSnapshot"]["teamId"] == team["id"]
            assert len(manifest["workGraph"]["items"]) == 3
            assert manifest["workGraph"]["items"][1]["dependsOnWorkItemIds"] == [
                manifest["workGraph"]["items"][0]["workItemId"]
            ]
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": lead_command["id"],
                    "sessionId": lead_command["sessionId"],
                    "runId": lead_command["runId"],
                    "agent": "codex",
                    "roundResult": {"status": "continue", "work": {
                        "status": "done", "evidence": ["Delegated implementation"],
                        "plan": [{"agentId": support["id"], "objective": "Implement the feature",
                                  "acceptanceCriteria": ["Feature validated"], "expectedOutputs": ["Implementation and tests"]}],
                    }},
                    "exitCode": 0,
                    "agentLog": "done",
                },
                "node_token",
            )
            [support_command] = registry.take_commands("sbx_alice", "node_token")
            assert support_command["logicalAgentId"] == support["id"]
            assert support_command["agent"] == "claude"
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": support_command["id"],
                    "sessionId": support_command["sessionId"],
                    "runId": support_command["runId"],
                    "agent": "claude",
                    "roundResult": {"status": "continue", "work": {"status": "done", "evidence": ["Implementation tests passed"]}},
                    "exitCode": 0,
                    "agentLog": "reviewed",
                },
                "node_token",
            )

            [synthesis] = registry.take_commands("sbx_alice", "node_token")
            assert synthesis["logicalAgentId"] == lead["id"]
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": synthesis["id"], "sessionId": synthesis["sessionId"],
                "runId": synthesis["runId"], "agent": synthesis["agent"], "exitCode": 0, "agentLog": "Final synthesis",
                "roundResult": {"status": "done", "work": {"status": "done", "evidence": ["Reviewed implementation and tests"]}},
            }, "node_token")
            agent_store.update_agent(lead["id"], {"enabled": False})
            second = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Blocked lead work",
                    "assignedTeamId": team["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )
            result = await scheduler.tick()
            assert result.dispatched == 0
            assert result.skipped == 1
            assert registry.take_commands("sbx_alice", "node_token") == []
            updated = task_store.get_task(second["id"])
            assert updated["status"] == "blocked"
            assert updated["dispatchOutcome"]["state"] == "rejected"
            assert updated["dispatchOutcome"]["code"] == "agent_disabled"
            assert (
                updated["dispatchOutcome"]["message"]
                == "Agent Lead is disabled."
            )

    asyncio.run(run_flow())


@pytest.mark.parametrize("style", [None, "build_review", "pipeline"])
def test_scheduler_fires_team_routine_into_team_owned_thread(style) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, task_store, automation_store = _database_stores(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex", "claude"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                    "status": "ready",
                },
                "ui_token",
            )
            agent_store = make_agent_store(root)
            placements = make_agent_placement_store(root)
            lead = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Lead",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                },
            )
            support = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Support",
                    "executorKind": "claude",
                    "defaultRole": "implementer",
                },
            )
            placements.create_placement(lead, "sbx_alice")
            placements.create_placement(support, "sbx_alice")
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placements,
            )
            teams = make_team_store(root)
            team = teams.create_team(
                "alice",
                {
                    "name": "Routine delivery",
                    "leadAgentId": lead["id"],
                    "memberAgentIds": [lead["id"], support["id"]],
                },
            )
            routine = task_store.create_task(
                {
                    "title": "Daily Team report",
                    **({"collaborationStyle": style} if style else {}),
                    "ownerUserId": "requester",
                    "assigneeUserId": "alice",
                    "assignedTeamId": team["id"],
                    "isRoutine": True,
                    "routineTriggers": DAILY_9_UTC,
                    "routineState": "active",
                    "routineNextRunAt": "2026-10-13T09:00:00+00:00",
                }
            )

            result = await TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                team_store=teams,
                automations=_automation_service(session_store, task_store, automation_store),
                now=lambda: SLOT_NOW,
            ).tick()

            assert result.fired == 1
            assert result.dispatched == 1
            [occurrence_id] = task_store.get_task(routine["id"])["occurrenceIds"]
            occurrence = task_store.get_task(occurrence_id)
            assert occurrence["assignedTeamId"] == team["id"]
            assert occurrence["sourceRoutineId"] == routine["id"]
            assert occurrence.get("collaborationStyle") == style
            [session_id] = occurrence["linkedSessionIds"]
            session = session_store.get_session(session_id)
            assert session["teamId"] == team["id"]
            assert session["ownerUserId"] == "alice"
            assert session["ownerAgentId"] == lead["id"]
            [manifest] = session["collaborationRounds"]
            assert manifest["style"] == (style or "build_review")
            assert manifest["teamSnapshot"]["collaborationStyle"] == (style or "build_review")
            assert len(manifest["assignments"]) == 2
            [lead_command] = registry.take_commands("sbx_alice", "node_token")
            assert lead_command["logicalAgentId"] == lead["id"]
            assert not lead_command["state"].get("team_plan_candidates")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": lead_command["id"],
                    "sessionId": lead_command["sessionId"],
                    "runId": lead_command["runId"],
                    "agent": "codex",
                    "roundResult": {"status": "continue", "work": {
                        "status": "done", "evidence": ["Implementation tests passed"],
                    }},
                    "exitCode": 0,
                    "agentLog": "lead result",
                },
                "node_token",
            )
            [support_command] = registry.take_commands("sbx_alice", "node_token")
            assert support_command["logicalAgentId"] == support["id"]
            assert support_command["agent"] == "claude"
            assert support_command["state"]["team_phase"] == (
                "execution" if style == "pipeline" else "review"
            )

    asyncio.run(run_flow())


def test_scheduler_records_team_unavailable_without_claiming() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            agent_store = make_agent_store(root)
            placements = make_agent_placement_store(root)
            member = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Unavailable",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                    "enabled": False,
                },
            )
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placements,
            )
            teams = make_team_store(root)
            team = teams.create_team(
                "alice",
                {
                    "name": "Delivery",
                    "leadAgentId": member["id"],
                    "memberAgentIds": [member["id"]],
                },
            )
            task = task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Wait for the team",
                    "assignedTeamId": team["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            result = await TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                team_store=teams,
            ).tick()

            updated = task_store.get_task(task["id"])
            assert result.dispatched == 0
            assert updated["status"] == "blocked"
            assert updated["dispatchOutcome"]["state"] == "rejected"
            assert updated["dispatchOutcome"]["code"] == "agent_disabled"
            assert "dispatchClaim" not in updated

    asyncio.run(run_flow())


def test_scheduler_requests_managed_capacity_for_unroutable_team_lead() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root), task_store=task_store
            )
            managed_nodes = make_managed_node_store(root)
            agent_store = make_agent_store(root)
            placements = make_agent_placement_store(root)
            lead = agent_store.create_agent(
                "alice",
                {
                    "displayName": "Lead",
                    "executorKind": "codex",
                    "defaultRole": "implementer",
                },
            )
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agent_store,
                agent_placement_store=placements,
            )
            teams = make_team_store(root)
            team = teams.create_team(
                "alice",
                {
                    "name": "Delivery",
                    "leadAgentId": lead["id"],
                    "memberAgentIds": [lead["id"]],
                },
            )
            task_store.create_task(
                {
                    **ROUTINE_RUN,
                    "title": "Provision for the Team lead",
                    "assignedTeamId": team["id"],
                    "assigneeUserId": "alice",
                    "status": "assigned",
                }
            )

            result = await TaskScheduler(
                task_store=task_store,
                registry=registry,
                backend=backend,
                team_store=teams,
                managed_node_store=managed_nodes,
            ).tick()

            assert result.dispatched == 0
            assert result.skipped == 1
            [managed] = managed_nodes.list_nodes()
            assert managed["userId"] == "alice"
            assert managed["desiredState"] == "running"

    asyncio.run(run_flow())


class _FixedOrgSettings:
    def __init__(self, max_task_rounds: int) -> None:
        self._settings = {"maxTaskRounds": max_task_rounds}

    def get_settings(self) -> dict:
        return dict(self._settings)


def _round_scheduler_fixture(root: str, *, max_task_rounds: int, automation: bool = False):
    task_store = make_task_store(root)
    projects = DatabaseProjectStore(f"sqlite:///{root}/projects.db", create_schema=True)
    registry = DaemonNodeRegistry(
        make_session_store(root), make_daemon_store(root), task_store=task_store, project_store=projects,
    )
    node = registry.register(
        {
            "sandboxId": "sbx_alice",
            "userId": "alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "round-result", PROJECT_CAPABILITY],
            "status": "ready",
        },
        "ui_token",
    )
    agent_store = make_agent_store(root)
    placements = make_agent_placement_store(root)
    agent = agent_store.create_agent(
        "alice",
        {"displayName": "Solo", "executorKind": "codex", "defaultRole": "implementer"},
    )
    placements.create_placement(agent, "sbx_alice")
    backend = ServerDaemonNodeBackend(
        registry, agent_store=agent_store, agent_placement_store=placements
    )
    # Rounds are backlog work, and backlog work runs inside a project.
    project = project_for(projects, "alice", node, [agent["id"]])
    scheduler = TaskScheduler(
        task_store=task_store,
        registry=registry,
        backend=backend,
        org_settings_store=_FixedOrgSettings(max_task_rounds),
        project_store=projects,
    )
    fields = {
        "title": "Migrate the billing tables",
        "assignedAgent": "codex",
        "assignedAgentId": agent["id"],
        "assigneeUserId": "alice",
        "ownerUserId": "alice",
        "projectId": project["id"],
        "status": "assigned",
    }
    if automation:
        routine = task_store.create_task({**fields, "isRoutine": True, "routineState": "active"})
        task = task_store.create_triggered_occurrence(
            routine["id"], run_date="2026-10-13", trigger_kind="schedule", depth=0,
            context="---\nTrigger context\nFired by: Schedule\n- Schedule: Daily at 09:00 (UTC)",
        )
        assert task and task["sourceRoutineId"] == routine["id"]
    else:
        task = task_store.create_task(fields)
    return task_store, registry, scheduler, task


def _report_round(registry, command, status: str) -> None:
    event_fields = {
        "commandId": command["id"],
        "sessionId": command["sessionId"],
        "runId": command["runId"],
        "agent": command["agent"],
        "leaseId": command["leaseId"],
    }
    registry.handle_event("sbx_alice", {"type": "run.executing", **event_fields}, "node_token")
    registry.handle_event(
        "sbx_alice",
        {
            "type": "run.completed",
            **event_fields,
            "exitCode": 0,
            "agentLog": '{"type":"item.completed","item":{"type":"agent_message","text":"Worked on the migration."}}',
            "roundResult": {"status": status, "note": "more to do"},
        },
        "node_token",
    )


@pytest.mark.parametrize("automation", [False, True], ids=["task", "automation"])
@pytest.mark.parametrize("update", ["none", "task-edit", "follow-up"])
def test_scheduler_continues_in_the_same_thread_without_a_new_user_message(
    automation, update, monkeypatch,
) -> None:
    from relay.sessions.agent_state import initial_agent_state
    from relay.sessions.controller import SessionController

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store, registry, scheduler, task = _round_scheduler_fixture(
                root, max_task_rounds=3, automation=automation,
            )

            assert (await scheduler.tick()).dispatched == 1
            [first] = registry.take_commands("sbx_alice", "node_token")
            _report_round(registry, first, "continue")
            sid = first["sessionId"]
            follow_up = None
            expected_goal = first["state"]["task_goal"]
            if update == "task-edit":
                title = f"{task['title']} in staging"
                task_store.update_task(task["id"], {"title": title})
                expected_goal = title + expected_goal.removeprefix(task["title"])
            elif update == "follow-up":
                follow_up = expected_goal = "Only verify the staging migration"
                SessionController(registry.store).record_user_message(
                    sid, follow_up, actor_user_id="alice",
                )
                competing = registry.prepare_run_request(
                    "sbx_alice", sid, follow_up, [{"executorKind": "codex"}],
                    initial_agent_state(follow_up),
                )
                assert (await scheduler.tick()).dispatched == 0
                waiting = task_store.get_task(task["id"])
                assert waiting["status"] == "queued"
                assert waiting["dispatchOutcome"]["code"] == "capacity_exhausted"
                assert not waiting.get("dispatchClaim")
                assert registry.cancel_run_request_before_delivery(competing["id"], "Stopped before delivery.")

            def reject_full_history(_session_id):
                pytest.fail("Scheduled dispatch must not hydrate the full Thread history")

            with monkeypatch.context() as patch:
                patch.setattr(registry.store, "get_session", reject_full_history)
                assert (await scheduler.tick()).dispatched == 1
            [second] = registry.take_commands("sbx_alice", "node_token")

            # Same thread, so the second round opens the workspace the first
            # round left behind instead of an empty one.
            assert second["sessionId"] == sid
            assert second["runId"] != first["runId"]
            session = registry.store.get_session(sid)
            assert [event["text"] for event in session["events"] if event["type"] == "user.message"] == (
                [follow_up] if follow_up else []
            )
            assert second["state"]["task_goal"] == expected_goal
            context = second["state"].get("prior_conversation", "") + second["state"].get("prior_agent_bridge", "")
            assert "Worked on the migration." in context
            _report_round(registry, second, "done")

            finished = task_store.get_task(task["id"])
            assert finished["status"] == "review"
            assert finished["roundCount"] == 1

    asyncio.run(run_flow())


def test_scheduler_stops_a_task_that_never_reports_itself_finished() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            task_store, registry, scheduler, task = _round_scheduler_fixture(
                root, max_task_rounds=2
            )

            for _ in range(2):
                assert (await scheduler.tick()).dispatched == 1
                [command] = registry.take_commands("sbx_alice", "node_token")
                _report_round(registry, command, "continue")

            # Budget spent: the next tick refuses instead of looping forever.
            assert (await scheduler.tick()).dispatched == 0
            assert registry.take_commands("sbx_alice", "node_token") == []
            stopped = task_store.get_task(task["id"])
            assert stopped["status"] == "waiting_for_human"
            assert stopped["dispatchOutcome"]["code"] == "round_budget_exhausted"
            assert "2-round budget" in stopped["activity"][-1]["message"]
            # The wait quotes why it stopped, and names the thread to answer in.
            assert "2-round budget" in stopped["waitingReason"]
            assert stopped["waitingSessionId"] == command["sessionId"]
            # A spent budget is a wait of its own kind, with an id to answer.
            assert stopped["waitingRequest"]["kind"] == "budget"
            assert stopped["waitingRequest"]["questionId"].startswith("q_")

    asyncio.run(run_flow())


def _legacy_fixture(root: str):
    """A registered claude computer plus empty agent/placement stores."""
    session_store = make_session_store(root)
    task_store = make_task_store(root)
    registry = DaemonNodeRegistry(
        session_store, make_daemon_store(root), task_store=task_store
    )
    registry.register(
        {
            "sandboxId": "sbx_alice",
            "userId": "alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "workspaceId": "machine-a",
            "protocolVersion": 1,
            "supportedAgents": ["claude"],
            "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
            "status": "ready",
        }
    )
    return (
        registry,
        make_agent_store(root),
        make_agent_placement_store(root),
        {"id": "task-1", "ownerUserId": "alice", "assignments": [{"agent": "claude"}]},
    )


def _declare(agents, display_name: str):
    return agents.create_agent(
        "alice",
        {
            "displayName": display_name,
            "executorKind": "claude",
            "defaultRole": "implementer",
            "computerId": "device:alice:machine-a",
        },
    )


def test_legacy_assignment_resolves_to_a_declared_agent() -> None:
    with TemporaryDirectory() as root:
        registry, agents, placements, task = _legacy_fixture(root)
        agent = _declare(agents, "Ada")
        resolved = materialize_legacy_agent_assignment(
            task,
            "claude",
            registry=registry,
            agent_store=agents,
            placement_store=placements,
        )
        assert resolved == {"agent": "claude", "agentId": agent["id"]}


def test_legacy_assignment_without_a_declared_agent_creates_nothing() -> None:
    with TemporaryDirectory() as root:
        registry, agents, placements, task = _legacy_fixture(root)
        resolved = materialize_legacy_agent_assignment(
            task,
            "claude",
            registry=registry,
            agent_store=agents,
            placement_store=placements,
        )
        assert resolved is None
        assert agents.list_agents(supervisor_user_id="alice") == []


def test_legacy_assignment_picks_deterministically_among_candidates() -> None:
    with TemporaryDirectory() as root:
        registry, agents, placements, task = _legacy_fixture(root)
        first = _declare(agents, "Ada")
        second = _declare(agents, "Grace")
        expected = min(
            (first, second), key=lambda agent: (agent["createdAt"], agent["id"])
        )["id"]
        for _ in range(3):
            resolved = materialize_legacy_agent_assignment(
                task,
                "claude",
                registry=registry,
                agent_store=agents,
                placement_store=placements,
            )
            assert resolved["agentId"] == expected


@pytest.mark.parametrize("failure", ["malformed", "timeout"])
def test_scheduler_records_one_failure_and_dispatches_the_next(monkeypatch, failure) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            task_store = make_task_store(root)
            registry = DaemonNodeRegistry(
                session_store, make_daemon_store(root), task_store=task_store
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            backend, agent = _logical_backend(root, registry, "sbx_alice")
            fields = {
                **ROUTINE_RUN,
                "assignedAgent": "codex",
                "assignedAgentId": agent["id"],
                "assigneeUserId": "alice",
                "status": "assigned",
            }
            poisoned = task_store.create_task({**fields, "title": "Malformed", "priority": "high"})
            healthy = task_store.create_task({**fields, "title": "Healthy", "priority": "low"})
            scheduler = TaskScheduler(task_store=task_store, registry=registry, backend=backend)
            if failure == "timeout":
                original_run = backend.run

                async def dispatch(node_id, request):
                    if request["taskId"] == poisoned["id"]:
                        raise TimeoutError("backend admission timed out")
                    return await original_run(node_id, request)

                monkeypatch.setattr(backend, "run", dispatch)

                def warning(message, **fields):
                    assert message != "Task dispatch still waiting on the daemon backend", fields

                monkeypatch.setattr("relay.tasks.scheduler.logger.warning", warning)
            else:
                original = scheduler._materialize_legacy_assignment

                def materialize(task):
                    if task["id"] == poisoned["id"]:
                        raise ValueError("corrupt row")
                    return original(task)

                monkeypatch.setattr(scheduler, "_materialize_legacy_assignment", materialize)

            result = await scheduler.tick()

            # The broken task is logged and skipped; it no longer stops every
            # task queued behind it from ever being dispatched.
            assert result.dispatched == 1
            assert result.skipped == (1 if failure == "malformed" else 0)
            assert task_store.get_task(healthy["id"])["linkedSessionIds"]
            assert not task_store.get_task(poisoned["id"]).get("linkedSessionIds")
            if failure == "timeout":
                assert task_store.get_task(poisoned["id"])["status"] == "blocked"

    asyncio.run(run_flow())


def test_await_dispatch_keeps_waiting_and_reports_a_slow_backend(monkeypatch) -> None:
    import concurrent.futures

    from relay.tasks import scheduler as scheduler_module

    warnings: list[dict] = []
    monkeypatch.setattr(scheduler_module, "DISPATCH_WAIT_WARNING_SECONDS", 0.01)
    monkeypatch.setattr(
        scheduler_module.logger, "warning", lambda message, **fields: warnings.append(fields)
    )
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(lambda: __import__("time").sleep(0.05) or "session")

        assert scheduler_module._await_dispatch(future, "task_1") == "session"

    assert warnings and warnings[0]["task_id"] == "task_1"


@pytest.mark.parametrize("policy", ["human", "automatic"])
def test_queued_project_task_starts_after_delivery(monkeypatch, policy):
    from relay.persistence.events import relay_task_event

    monkeypatch.setenv("RELAY_TASK_WIP_LIMIT", "1")

    async def run_flow():
        with TemporaryDirectory() as root:
            tasks, registry, scheduler, task = _round_scheduler_fixture(root, max_task_rounds=3)
            tasks.update_task(task["id"], {"acceptancePolicy": policy})
            queued = tasks.create_task({
                "title": "Next task in the same project", "projectId": task["projectId"],
                "assignedAgentId": task["assignedAgentId"], "assignedAgent": "codex",
                "assigneeUserId": "alice", "ownerUserId": "alice", "status": "assigned",
                "priority": "low",
            })
            assert (await scheduler.tick()).dispatched == 1
            [command] = registry.take_commands("sbx_alice", "node_token")
            waiting = tasks.get_task(queued["id"])
            assert waiting["status"] == "queued"
            assert waiting["dispatchOutcome"]["code"] == "task_wip_limit"
            # A completed process with unfinished work retains its WIP slot.
            _report_round(registry, command, "blocked")
            assert not registry.daemon_store.list_active_runs("sbx_alice")
            assert (await scheduler.tick()).dispatched == 0
            assert tasks.get_task(queued["id"])["status"] == "queued"
            assert tasks.count_wip("alice") == 1
            # Resume the same task and report a genuinely finished outcome.
            tasks.append_event(task["id"], relay_task_event("task.status", task["id"], {"status": "assigned"}))
            assert (await scheduler.tick()).dispatched == 1
            [continuation] = registry.take_commands("sbx_alice", "node_token")
            assert continuation["sessionId"] == command["sessionId"]
            session = registry.store.get_session(continuation["sessionId"])
            assert not any(event["type"] == "user.message" for event in session["events"])
            _report_round(registry, continuation, "done")
            delivery_status = "review" if policy == "human" else "done"
            assert tasks.get_task(task["id"])["status"] == delivery_status
            assert tasks.count_wip("alice") == 0
            assert (await scheduler.tick()).dispatched == 1
            [next_command] = registry.take_commands("sbx_alice", "node_token")
            assert next_command["sessionId"] == tasks.get_task(queued["id"])["linkedSessionIds"][-1]
            assert next_command["workspaceSubpath"] == command["workspaceSubpath"]
            assert tasks.get_task(task["id"])["status"] == delivery_status

    asyncio.run(run_flow())
