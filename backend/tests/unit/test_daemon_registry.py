from __future__ import annotations

import asyncio
import base64
import json
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event
from typing import Any
from uuid import UUID

import pytest
from relay.core.daemon_records import RUNTIME_STARTED_COMMAND_STATE_KEY
from relay.core.models import AGENT_NAMES
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.daemon_registry.records import daemon_active_run
from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from relay.daemon_registry.scheduling import effective_role_for_assignment, workspace_paths_match
from relay.daemon_registry.credentials import sandbox_ui_token_matches
from relay.daemon_registry.runs.artifacts import is_snapshotable_path
from relay.daemon_registry.records import _confined_workspace_path
from store_fixtures import make_agent_placement_store
from store_fixtures import make_agent_store
from store_fixtures import make_auth_store
from relay.persistence.daemon.store import DatabaseDaemonStore
from relay.persistence.engine import store_transaction
from store_fixtures import make_daemon_store, sqlite_url
from store_fixtures import make_session_store
from store_fixtures import drain_artifact_indexing
from relay.core.ids import new_database_id
from store_fixtures import make_task_store
from relay.sessions.controller import SessionController
from relay.sessions.handoff_files import handoff_file
from sqlalchemy import event, select, update


def database_daemon_store(root: str) -> DatabaseDaemonStore:
    return DatabaseDaemonStore(f"sqlite:///{root}/daemon.db", create_schema=True)


DAEMON_STORE_FACTORIES = [database_daemon_store]


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("delivery", ["queued", "dispatched", "expired"])
def test_cancel_before_delivery_preserves_delivered_task_reservation(
    daemon_store_factory, delivery: str,
) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        store.register_node(store_node_payload())
        sessions = make_session_store(root)
        session = sessions.create_session({
            "workspacePath": "/workspace/alice", "ownerUserId": "alice",
            "taskGoal": "retain ownership until exit",
        })
        task_id = new_database_id()
        request = store.create_run_request({
            "nodeId": "sbx_alice", "sessionId": session["id"],
            "taskId": task_id, "taskGoal": "retain ownership until exit",
            "assignments": [{"executorKind": "codex", "mode": "action"}],
            "state": {}, "status": "running",
        })
        command = {
            "id": new_database_id(), "type": "run.start",
            "sessionId": request["sessionId"], "runId": new_database_id(),
            "agent": "codex", "taskGoal": request["taskGoal"],
            "_runRequestId": request["id"],
        }
        store.update_run_request(request["id"], {"currentCommandId": command["id"]})
        store.enqueue_command("sbx_alice", command)
        if delivery != "queued":
            assert len(store.take_queued_commands(
                "sbx_alice", lease_seconds=-1 if delivery == "expired" else 60,
            )) == 1
        registry = DaemonNodeRegistry(sessions, store)

        result = registry.cancel_run_request_before_delivery(request["id"], "stop")

        if delivery != "queued":
            assert result is None
            assert store.active_run_request_for_task(task_id)["id"] == request["id"]
            assert store.get_command(command["id"])["status"] == "dispatched"
            SessionController(sessions).cancel_session(session["id"], "stop")
            registry.reap_stale_runs()
            assert store.active_run_request_for_task(task_id)["id"] == request["id"]
        else:
            assert result["status"] == "cancelled"
            assert store.active_run_request_for_task(task_id) is None
            assert store.take_queued_commands("sbx_alice") == []


def stored_daemon_event_types(store: object) -> list[str]:
    with store.engine.begin() as conn:
        return list(conn.scalars(select(store.events.c.type)))


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_run_request_status_transition_is_compare_and_set(
    daemon_store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        store.register_node(store_node_payload())
        request = store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": "ses_compare_and_set",
                "taskGoal": "transition once",
                "assignments": [{"executorKind": "codex", "mode": "action"}],
                "state": {},
                "status": "prepared",
            }
        )

        transitioned = store.update_run_request_if_status(
            request["id"], "prepared", {"status": "running"}
        )
        rejected = store.update_run_request_if_status(
            request["id"], "prepared", {"status": "cancelled"}
        )

        assert transitioned and transitioned["status"] == "running"
        assert rejected is None
        assert store.get_run_request(request["id"])["status"] == "running"


def test_database_run_request_status_transition_moves_the_node_reference() -> None:
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(store_node_payload())
        store.register_node(
            {
                **store_node_payload(),
                "id": "sbx_bob",
                "userId": "bob",
                "workspacePath": "/workspace/bob",
                "workspaceId": "repo:bob",
            }
        )
        request = store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": "ses_move_node",
                "taskGoal": "move once",
                "assignments": [{"executorKind": "codex", "mode": "action"}],
                "state": {},
                "status": "prepared",
            }
        )

        moved = store.update_run_request_if_status(
            request["id"],
            "prepared",
            {"status": "running", "nodeId": "sbx_bob"},
        )

        assert moved and moved["nodeId"] == "sbx_bob"
        assert store.get_run_request(request["id"])["nodeId"] == "sbx_bob"


def test_local_run_request_status_cas_is_shared_across_store_instances() -> None:
    with TemporaryDirectory() as root:
        first = make_daemon_store(root)
        second = make_daemon_store(root)
        first.register_node(store_node_payload())
        request = first.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": "ses_cross_instance_cas",
                "taskGoal": "choose one transition",
                "assignments": [{"executorKind": "codex", "mode": "action"}],
                "state": {},
                "status": "prepared",
            }
        )
        for store in (first, second):
            original_get = store.get_run_request

            def slow_get(request_id, original_get=original_get):
                value = original_get(request_id)
                time.sleep(0.03)
                return value

            store.get_run_request = slow_get

        with ThreadPoolExecutor(max_workers=2) as executor:
            transitions = list(
                executor.map(
                    lambda item: item[0].update_run_request_if_status(
                        request["id"], "prepared", {"status": item[1]}
                    ),
                    ((first, "running"), (second, "cancelled")),
                )
            )

        assert sum(item is not None for item in transitions) == 1
        assert first.get_run_request(request["id"])["status"] in (
            "running",
            "cancelled",
        )


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_notifies_when_command_becomes_visible(
    daemon_store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        notified: list[str] = []
        store.set_command_listener(notified.append)
        store.register_node(store_node_payload())

        with store_transaction(store.engine):
            store.enqueue_command("sbx_alice", run_start_command("cmd_one", "run_one"))
            assert notified == []

        assert notified == ["sbx_alice"]


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_bounds_each_node_command_queue(
    daemon_store_factory, monkeypatch
) -> None:
    monkeypatch.setenv("RELAY_DAEMON_MAX_QUEUED_COMMANDS_PER_NODE", "2")
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        store.register_node(store_node_payload())
        for index in range(2):
            store.enqueue_command(
                "sbx_alice",
                {
                    "id": f"cmd_workspace_{index}",
                    "type": "workspace.list",
                    "path": "",
                },
            )

        with pytest.raises(ValueError, match="command queue is full"):
            store.enqueue_command(
                "sbx_alice",
                {
                    "id": "cmd_workspace_overflow",
                    "type": "workspace.list",
                    "path": "",
                },
            )


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_persists_workspace_responses(
    daemon_store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        notified: list[str] = []
        store.set_workspace_listener(notified.append)
        store.register_node(store_node_payload())
        response = {
            "type": "workspace.listing",
            "commandId": "cmd_workspace",
            "path": "",
            "exists": True,
            "entries": [],
        }
        store.enqueue_command(
            "sbx_alice",
            {"id": "cmd_workspace", "type": "workspace.list", "path": ""},
        )
        store.take_queued_commands("sbx_alice")

        store.record_workspace_response("sbx_alice", response)

        assert store.get_workspace_response("cmd_workspace") == response
        assert notified == ["cmd_workspace"]


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_rejects_uncorrelated_workspace_responses(
    daemon_store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        store.register_node(store_node_payload())
        store.register_node(
            {
                **store_node_payload(),
                "id": "sbx_bob",
                "userId": "bob",
                "workspaceId": "repo:other",
            }
        )
        store.enqueue_command(
            "sbx_alice",
            {"id": "cmd_workspace", "type": "workspace.list", "path": ""},
        )
        store.take_queued_commands("sbx_alice")
        response = {
            "type": "workspace.listing",
            "commandId": "cmd_workspace",
            "path": "",
            "exists": True,
            "entries": [],
        }

        with pytest.raises(PermissionError, match="different daemon node"):
            store.record_workspace_response("sbx_bob", response)
        with pytest.raises(KeyError):
            store.record_workspace_response(
                "sbx_alice", {**response, "commandId": "cmd_missing"}
            )

        assert store.get_workspace_response("cmd_workspace") is None


def test_registry_hydrates_node_registered_after_replica_start() -> None:
    with TemporaryDirectory() as root:
        database_url = f"sqlite:///{root}/daemon.db"
        first = DaemonNodeRegistry(
            make_session_store(root),
            DatabaseDaemonStore(database_url, create_schema=True),
        )
        second = DaemonNodeRegistry(
            make_session_store(root), DatabaseDaemonStore(database_url)
        )
        first.register(
            {
                "sandboxId": "node_late",
                "userId": "alice",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            }
        )

        heartbeat = second.heartbeat("node_late", "node_token")

        assert heartbeat["timeoutMs"] > 0
        assert second.get("node_late")["agents"]["codex"] == "ready"


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_provisioned_daemon_nodes_use_uuid_ids(daemon_store_factory) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(
            make_session_store(root), daemon_store_factory(root)
        )

        node, _, _ = registry.provision_pending(
            "alice", "/Users/alice/project", "boxlite", "user-device"
        )

        assert str(UUID(node["id"])) == node["id"]


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("workspace_id", [None, "host-id"])
def test_concurrent_local_enrollment_is_idempotent_across_registries(
    daemon_store_factory, workspace_id,
) -> None:
    """Two backend replicas must issue one launchable pending computer."""
    with TemporaryDirectory() as root:
        registries = [
            DaemonNodeRegistry(make_session_store(root), daemon_store_factory(root))
            for _ in range(2)
        ]
        both_checked_for_an_existing_node = Barrier(2)
        for registry in registries:
            original_find = registry.find_by_user

            def synchronized_find(
                user_id: str,
                workspace_path: str | None = None,
                *,
                workspace_id: str | None = None,
                _find=original_find,
            ) -> dict[str, Any] | None:
                result = _find(user_id, workspace_path, workspace_id=workspace_id)
                both_checked_for_an_existing_node.wait(timeout=5)
                return result

            registry.find_by_user = synchronized_find  # type: ignore[method-assign]

        with ThreadPoolExecutor(max_workers=2) as executor:
            enrollments = list(
                executor.map(
                    lambda registry: registry.provision_pending(
                        "alice",
                        "/Users/alice/project",
                        "none",
                        "user-device",
                        workspace_id=workspace_id,
                    ),
                    registries,
                )
            )

        nodes = [enrollment[0] for enrollment in enrollments]
        ui_tokens = [enrollment[1] for enrollment in enrollments]
        node_tokens = [enrollment[2] for enrollment in enrollments]
        assert len({node["id"] for node in nodes}) == 1
        assert sum(token is not None for token in ui_tokens) == 1
        # Only the creator can return the secret; replicas cannot recover it.
        assert sum(token is not None for token in node_tokens) == 1

        restarted = DaemonNodeRegistry(
            make_session_store(root), daemon_store_factory(root)
        )
        matches = [
            node
            for node in restarted.sandboxes.values()
            if node.get("userId") == "alice"
            and workspace_paths_match(
                node.get("workspacePath"), "/Users/alice/project"
            )
            and not node.get("retiredAt")
            and node.get("status") != "deleted"
        ]
        assert len(matches) == 1


def store_node_payload() -> dict[str, object]:
    return {
        "id": "sbx_alice",
        "userId": "alice",
        "workspacePath": "/workspace/alice",
        "workspaceId": "repo:relay",
        "status": "ready",
        "agents": {"codex": "ready"},
        "token": None,
        "nodeToken": "tok_secret",
        "nodeTokenHash": "sha256:hash",
        "createdAt": "2026-06-13T00:00:00.000Z",
        "updatedAt": "2026-06-13T00:00:00.000Z",
    }


def run_start_command(command_id: str, run_id: str) -> dict[str, str]:
    return {
        "id": command_id,
        "type": "run.start",
        "sessionId": f"ses_{run_id}",
        "runId": run_id,
        "agent": "codex",
        "taskGoal": "fix auth",
    }


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_retains_managed_runtime_identity_after_delete(
    daemon_store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        assert store.historical_managed_runtime_ids("computer_one") == set()
        store.register_node(
            {
                **store_node_payload(),
                "id": "runtime_old",
                "managedNodeId": "computer_one",
            }
        )

        store.delete_node("runtime_old")

        assert store.historical_managed_runtime_ids("computer_one") == {"runtime_old"}
        assert store.historical_managed_node_id("runtime_old") == "computer_one"
        assert store.historical_managed_node_ids(
            {"runtime_old", "runtime_missing"}
        ) == {"runtime_old": "computer_one"}


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_pending_user_device_enrollment_rotates_token_after_restart(
    daemon_store_factory,
) -> None:
    # Pending enrollments can be retried, but the old secret is unrecoverable.
    with TemporaryDirectory() as root:
        first = DaemonNodeRegistry(make_session_store(root), daemon_store_factory(root))
        node, _, first_token = first.provision_pending(
            "alice", "/Users/alice/project", "boxlite", "user-device"
        )

        restarted = DaemonNodeRegistry(
            make_session_store(root), daemon_store_factory(root)
        )
        retried, _, replacement_token = restarted.provision_pending(
            "alice", "/Users/alice/project", "boxlite", "user-device"
        )

        assert retried["id"] == node["id"]
        assert replacement_token
        assert replacement_token != first_token
        registration = {
            "sandboxId": node["id"],
            "userId": "alice",
            "workspacePath": "/Users/alice/project",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", "thread-workspaces", "round-result"],
            "status": "ready",
        }
        assert (
            restarted.register({**registration, "token": replacement_token})["status"]
            == "ready"
        )


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_reissue_authenticates_after_restart_without_recoverable_secrets(daemon_store_factory) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store_factory(root))
        node, _, token = registry.provision_pending(
            "alice", "/Users/alice/project", "none", "user-device"
        )

        restarted = DaemonNodeRegistry(
            make_session_store(root), daemon_store_factory(root)
        )
        assert restarted.reveal_node_token(node["id"]) is None

        updated, new_token = restarted.reissue_node_token(node["id"])

        assert new_token != token
        assert updated["credentialVersion"] == 2
        assert restarted.reveal_node_token(node["id"]) is None
        registration = {
            "sandboxId": node["id"],
            "userId": "alice",
            "workspacePath": "/Users/alice/project",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "status": "ready",
        }
        with pytest.raises(PermissionError):
            restarted.register({**registration, "token": token})
        # Only the hash survives; a third process can authenticate but not reveal it.
        third = DaemonNodeRegistry(make_session_store(root), daemon_store_factory(root))
        assert third.reveal_node_token(node["id"]) is None
        assert third.register({**registration, "token": new_token})["status"] == "ready"


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_managed_node_token_is_neither_persisted_nor_reissuable(
    daemon_store_factory,
) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store_factory(root))
        node, _ = registry.enroll_managed_node(
            {"id": "managed_one", "userId": "alice"},
            {"id": "attempt_one"},
            {"workspacePath": "/Users/alice/project"},
        )

        assert registry.reveal_node_token(node["id"]) is None
        with pytest.raises(ValueError):
            registry.reissue_node_token(node["id"])


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_node_token_secret_stays_out_of_daemon_events(daemon_store_factory) -> None:
    with TemporaryDirectory() as root:
        store = daemon_store_factory(root)
        registry = DaemonNodeRegistry(make_session_store(root), store)
        node, _, token = registry.provision_pending(
            "alice", "/Users/alice/project", "none", "user-device"
        )
        registry.reissue_node_token(node["id"])

        with store.engine.begin() as conn:
            raw = " ".join(
                json.dumps(row) for row in conn.scalars(select(store.events.c.payload))
            )
        assert token not in raw
        assert "nodeTokenSecret" not in raw


def test_explicit_sandbox_provision_targets_requested_node() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        backend = ServerDaemonNodeBackend(registry)
        registry.register(
            {
                "sandboxId": "sbx_bob",
                "userId": "bob",
                "token": "node_token",
                "workspacePath": "/workspace/bob",
                "protocolVersion": 1,
                "supportedAgents": ["claude"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "old_ui_token",
        )

        sandbox = backend.provision(
            {
                "userId": "admin",
                "sandboxId": "sbx_bob",
                "workspacePath": "/workspace/admin",
                "token": "new_ui_token",
                "nodeToken": "node_token",
            }
        )

        assert sandbox["id"] == "sbx_bob"
        assert sandbox["userId"] == "bob"
        assert sandbox["status"] == "ready"
        assert sandbox_ui_token_matches(registry.get("sbx_bob") or {}, "new_ui_token")


def test_daemon_registration_poll_and_completion_updates_session() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            run_task = asyncio.create_task(
                backend.run(
                    "sbx_alice",
                    {
                        "taskGoal": "review auth",
                        "assignments": [{"agent": "codex"}],
                    },
                )
            )
            await asyncio.sleep(0)
            session = await run_task
            assert session["status"] == "running"
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["workspaceLayout"] == "thread"
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "approved",
                    "sequence": 0,
                },
                "node_token",
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "looks fine",
                },
                "node_token",
            )

            session = session_store.get_session(session["id"])
            assert session["status"] == "completed"
            assert "reviewVerdict" not in session
            assert registry.monitor_nodes()[0]["queuedCommandCount"] == 0

    asyncio.run(run_flow())


def test_first_dispatch_refuses_to_downgrade_thread_layout_for_old_daemon() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_legacy",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_legacy",
                {
                    "taskGoal": "continue during rolling upgrade",
                    "assignments": [{"agent": "codex"}],
                },
            )
            assert registry.take_commands("sbx_legacy", "node_token") == []
            persisted = session_store.get_session(session["id"])
            assert persisted["workspaceLayout"] == "thread"
            assert persisted["status"] == "failed"

    asyncio.run(run_flow())


def test_confined_workspace_path_rejects_escaping_subpaths() -> None:
    # The joined path becomes the root that daemon-reported generated files are
    # confined against, so a subpath that climbs out would widen what a node can
    # index. Project subpaths are server-generated today; this keeps that true
    # if a caller ever threads one through from a payload.
    assert _confined_workspace_path("/srv/workspace", "projects/prj_one") == (
        "/srv/workspace/projects/prj_one"
    )
    assert _confined_workspace_path("/srv/workspace", "../../etc") is None
    assert _confined_workspace_path("/srv/workspace", "/etc") is None
    assert _confined_workspace_path("/srv/workspace", "projects/../../etc") is None


def test_project_dispatch_carries_shared_workspace_subpath() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "workspaceId": "machine-a",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": [
                        "workspace-scope", "thread-workspaces",
                        "project-workspaces",
                        "generated-files",
                    ],
                    "status": "ready",
                },
                "ui_token",
            )
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "workspaceLayout": "project",
                    "workspaceSubpath": "projects/prj_one",
                    "projectId": "prj_one",
                    "computerId": "device:alice:machine-a",
                    "ownerUserId": "alice",
                    "taskGoal": "share project state",
                }
            )

            await backend.run(
                "sbx_alice",
                {
                    "sessionId": session["id"],
                    "taskGoal": "share project state",
                    "assignments": [{"agent": "codex"}],
                },
            )

            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["workspaceLayout"] == "project"
            assert command["workspaceSubpath"] == "projects/prj_one"
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "created report.pdf",
                    "generatedFiles": [
                        {
                            "relativePath": "report.pdf",
                            "title": "report.pdf",
                            "bytes": 42,
                            "contentType": "application/pdf",
                        }
                    ],
                },
                "node_token",
            )
            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            [artifact] = [
                item
                for item in updated["artifacts"]
                if item["kind"] == "workspace_file"
            ]
            assert artifact["path"] == "/workspace/alice/projects/prj_one/report.pdf"

    asyncio.run(run_flow())


def test_task_dispatch_carries_shared_workspace_subpath() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "workspaceId": "machine-a",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": [
                        "workspace-scope", "thread-workspaces",
                        "task-workspaces",
                        "generated-files",
                    ],
                    "status": "ready",
                },
                "ui_token",
            )
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "workspaceLayout": "task",
                    "workspaceSubpath": "tasks/tsk_one",
                    "computerId": "device:alice:machine-a",
                    "ownerUserId": "alice",
                    "taskGoal": "share task state",
                }
            )

            await backend.run(
                "sbx_alice",
                {
                    "sessionId": session["id"],
                    "taskGoal": "share task state",
                    "assignments": [{"agent": "codex"}],
                },
            )

            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["workspaceLayout"] == "task"
            assert command["workspaceSubpath"] == "tasks/tsk_one"
            assert command["artifactsDir"] == "artifacts"
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "created report.md",
                    "generatedFiles": [
                        {
                            "relativePath": "report.md",
                            "title": "report.md",
                            "bytes": 17,
                            "contentType": "text/markdown",
                        }
                    ],
                },
                "node_token",
            )
            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            [artifact] = [
                item
                for item in updated["artifacts"]
                if item["kind"] == "workspace_file"
            ]
            assert artifact["path"] == "/workspace/alice/tasks/tsk_one/report.md"

    asyncio.run(run_flow())


def test_task_dispatch_fails_if_the_daemon_loses_task_workspace_support() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            backend = ServerDaemonNodeBackend(registry)
            registration = {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "workspaceId": "machine-a",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces", "task-workspaces"],
                "status": "ready",
            }
            registry.register(registration, "ui_token")
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "workspaceLayout": "task",
                    "workspaceSubpath": "tasks/tsk_one",
                    "computerId": "device:alice:machine-a",
                    "ownerUserId": "alice",
                    "taskGoal": "keep task files isolated",
                }
            )

            await backend.run(
                "sbx_alice",
                {
                    "sessionId": session["id"],
                    "taskGoal": session["taskGoal"],
                    "assignments": [{"agent": "codex"}],
                },
            )
            registry.register(
                {
                    **registration,
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                },
                "ui_token",
            )

            assert registry.take_commands("sbx_alice", "node_token") == []
            failed = session_store.get_session(session["id"])
            assert failed["status"] == "failed"
            assert "task-workspaces support" in failed["finalOutcome"]

    asyncio.run(run_flow())


@pytest.mark.parametrize("downgrade_before_dispatch", [False, True])
@pytest.mark.parametrize("lost_capability", ["project-links", "project-workspace-scope"])
def test_linked_project_dispatch_fails_if_daemon_loses_link_support(downgrade_before_dispatch, lost_capability) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            backend = ServerDaemonNodeBackend(registry)
            registration = {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "workspaceId": "machine-a",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces", "project-workspaces", "project-links", "project-workspace-scope"],
                "status": "ready",
            }
            registry.register(registration, "ui_token")
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "workspaceLayout": "project",
                    "workspaceSubpath": "links/repo",
                    "computerId": "device:alice:machine-a",
                    "ownerUserId": "alice",
                    "taskGoal": "keep task files isolated",
                }
            )

            if downgrade_before_dispatch:
                registry.register(
                    {**registration, "capabilities": [cap for cap in registration["capabilities"] if cap != lost_capability]},
                    "ui_token",
                )
            await backend.run(
                "sbx_alice",
                {
                    "sessionId": session["id"],
                    "taskGoal": session["taskGoal"],
                    "assignments": [{"agent": "codex"}],
                },
            )
            registry.register(
                {
                    **registration,
                    "capabilities": [cap for cap in registration["capabilities"] if cap != lost_capability],
                },
                "ui_token",
            )

            assert registry.take_commands("sbx_alice", "node_token") == []
            failed = session_store.get_session(session["id"])
            assert failed["status"] == "failed"
            assert f"{lost_capability} support" in failed["finalOutcome"]

    asyncio.run(run_flow())


def test_command_poll_cannot_observe_run_before_request_links_command() -> None:
    class PausingDaemonStore(DatabaseDaemonStore):
        def __init__(self, database_url: str):
            super().__init__(database_url, create_schema=True)
            self.enqueued = Event()
            self.release_enqueue = Event()

        def publish_command(
            self, command_id: str, *, request_id: str | None = None
        ) -> dict[str, object] | None:
            self.enqueued.set()
            assert self.release_enqueue.wait(timeout=5)
            return super().publish_command(command_id, request_id=request_id)

    with TemporaryDirectory() as root:
        database_url = f"sqlite:///{root}/daemon.db"
        daemon_store = PausingDaemonStore(database_url)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        second_registry = DaemonNodeRegistry(
            make_session_store(root), DatabaseDaemonStore(database_url)
        )

        with ThreadPoolExecutor(max_workers=2) as executor:
            run_future = executor.submit(
                lambda: asyncio.run(
                    ServerDaemonNodeBackend(registry).run(
                        "sbx_alice",
                        {
                            "taskGoal": "dispatch atomically",
                            "assignments": [{"agent": "codex"}],
                        },
                    )
                )
            )
            assert daemon_store.enqueued.wait(timeout=5)
            poll_future = executor.submit(
                second_registry.take_commands, "sbx_alice", "node_token"
            )
            try:
                assert poll_future.result(timeout=5) == []
            finally:
                daemon_store.release_enqueue.set()
            run_future.result(timeout=5)

            [command] = second_registry.take_commands("sbx_alice", "node_token")
            assert (
                second_registry.daemon_store.run_request_for_command(command["id"])
                is not None
            )
            assert any(
                run["id"] == command["runId"]
                for run in second_registry.store.get_session(command["sessionId"])[
                    "agentRuns"
                ]
            )


def test_dispatch_claim_prevents_reaper_from_creating_second_command() -> None:
    # Synchronize the race with events; allow slow CI workers to finish DB writes.
    wait_timeout = 10

    class PausingClaimStore(DatabaseDaemonStore):
        def __init__(self, database_url: str):
            super().__init__(database_url, create_schema=True)
            self.claimed = Event()
            self.release_claim = Event()

        def claim_run_request_dispatch(
            self, request_id: str, claim_id: str, lease_seconds: float
        ) -> dict[str, object] | None:
            request = super().claim_run_request_dispatch(
                request_id, claim_id, lease_seconds
            )
            if request:
                self.claimed.set()
                assert self.release_claim.wait(timeout=wait_timeout)
            return request

    with TemporaryDirectory() as root:
        database_url = f"sqlite:///{root}/daemon.db"
        daemon_store = PausingClaimStore(database_url)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        second = DaemonNodeRegistry(
            make_session_store(root), DatabaseDaemonStore(database_url)
        )

        with ThreadPoolExecutor(max_workers=2) as executor:
            run_future = executor.submit(
                lambda: asyncio.run(
                    ServerDaemonNodeBackend(registry).run(
                        "sbx_alice",
                        {
                            "taskGoal": "dispatch once",
                            "assignments": [{"agent": "codex"}],
                        },
                    )
                )
            )
            try:
                assert daemon_store.claimed.wait(timeout=wait_timeout)
                active_request = daemon_store.list_active_run_requests()[0]
                assert active_request["status"] == "dispatching"
                second.reap_stale_runs()
                assert second.take_commands("sbx_alice", "node_token") == []
            finally:
                daemon_store.release_claim.set()
            run_future.result(timeout=wait_timeout)

        [command] = second.take_commands("sbx_alice", "node_token")
        assert command["taskGoal"] == "dispatch once"
        assert second.take_commands("sbx_alice", "node_token") == []


def test_staged_command_is_published_after_dispatcher_crash() -> None:
    class FailingPublishStore(DatabaseDaemonStore):
        def __init__(self, database_url: str):
            super().__init__(database_url, create_schema=True)
            self.fail_once = True

        def publish_command(
            self, command_id: str, *, request_id: str | None = None
        ) -> dict[str, object] | None:
            if self.fail_once:
                self.fail_once = False
                raise RuntimeError("dispatcher crashed before publish")
            return super().publish_command(command_id, request_id=request_id)

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(
                session_store, FailingPublishStore(database_url)
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            with pytest.raises(RuntimeError, match="before publish"):
                await ServerDaemonNodeBackend(registry).run(
                    "sbx_alice",
                    {
                        "taskGoal": "recover dispatch",
                        "assignments": [{"agent": "codex"}],
                    },
                )

            restarted = DaemonNodeRegistry(
                make_session_store(root), DatabaseDaemonStore(database_url)
            )
            assert restarted.take_commands("sbx_alice", "node_token") == []
            restarted.reap_stale_runs()
            [command] = restarted.take_commands("sbx_alice", "node_token")
            assert command["taskGoal"] == "recover dispatch"
            assert (
                restarted.daemon_store.run_request_for_command(command["id"])
                is not None
            )

    asyncio.run(run_flow())


def test_staged_command_is_relinked_after_dispatcher_crash_before_link() -> None:
    class FailingLinkStore(DatabaseDaemonStore):
        def __init__(self, database_url: str):
            super().__init__(database_url, create_schema=True)
            self.fail_once = True

        def update_run_request_if_claimed(
            self,
            request_id: str,
            claim_key: str,
            claim_id: str,
            patch: dict[str, object],
        ) -> dict[str, object] | None:
            if self.fail_once and patch.get("currentCommandId"):
                self.fail_once = False
                raise RuntimeError("dispatcher crashed before link")
            return super().update_run_request_if_claimed(
                request_id, claim_key, claim_id, patch
            )

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            daemon_root = Path(root) / "daemon"
            database_url = sqlite_url(daemon_root)
            user_id = new_database_id()
            make_auth_store(root).ensure_user(user_id)
            make_auth_store(daemon_root).ensure_user(user_id)
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, FailingLinkStore(database_url))
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": user_id,
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            with pytest.raises(RuntimeError, match="before link"):
                await ServerDaemonNodeBackend(registry).run(
                    "sbx_alice",
                    {
                        "taskGoal": "recover orphaned stage",
                        "assignments": [{"agent": "codex"}],
                    },
                )

            restarted_store = DatabaseDaemonStore(database_url)
            [request] = restarted_store.list_active_run_requests("sbx_alice")
            staged = restarted_store.pending_command_for_run_request(request["id"])
            assert staged is not None

            restarted_sessions = make_session_store(root)
            restarted = DaemonNodeRegistry(restarted_sessions, restarted_store)
            snapshot_reads = []

            def observe_snapshot(_conn, _cursor, statement, _parameters, _context, _many):
                if statement.startswith("SELECT sessions.snapshot,"):
                    snapshot_reads.append(statement)

            assert restarted.take_commands("sbx_alice", "node_token") == []
            event.listen(restarted_sessions.engine, "before_cursor_execute", observe_snapshot)
            try:
                restarted.reap_stale_runs()
                [command] = restarted.take_commands("sbx_alice", "node_token")
                restarted.handle_event("sbx_alice", {
                    "type": "run.executing", "commandId": command["id"], "leaseId": command["leaseId"],
                    "sessionId": command["sessionId"], "runId": command["runId"],
                    "agent": command["agent"],
                }, "node_token")
            finally:
                event.remove(restarted_sessions.engine, "before_cursor_execute", observe_snapshot)
            assert command["id"] == staged["id"]
            assert (
                restarted_store.pending_command_for_run_request(request["id"]) is None
            )
            assert len(restarted_store.list_active_runs("sbx_alice")) == 1
            started = [
                item["runId"] for item in restarted_sessions.get_session(command["sessionId"])["events"]
                if item["type"] == "agent.started"
            ]
            assert started == [command["runId"]]
            assert not snapshot_reads

    asyncio.run(run_flow())


def test_daemon_output_batch_is_persisted_in_order_and_deduplicated_after_restart(
    monkeypatch,
) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 2,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "stream ordered output",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            batch = {
                "type": "run.output.batch",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "entries": [
                    {"stream": "stdout", "text": "out-1", "sequence": 0},
                    {"stream": "stderr", "text": "err-1", "sequence": 1},
                    {"stream": "stdout", "text": "out-2", "sequence": 2},
                ],
            }
            original_append = session_store.append_event
            failed_once = False

            def append_with_one_failure(
                session_id: str,
                event: dict[str, object],
                **kwargs: object,
            ) -> dict[str, object]:
                nonlocal failed_once
                if event.get("type") == "agent.output.batch" and not failed_once:
                    failed_once = True
                    raise RuntimeError("disk unavailable")
                return original_append(session_id, event, **kwargs)

            monkeypatch.setattr(session_store, "append_event", append_with_one_failure)
            with pytest.raises(RuntimeError, match="disk unavailable"):
                registry.handle_event("sbx_alice", batch, "node_token")
            registry.handle_event("sbx_alice", batch, "node_token")

            persisted_before_restart = [
                event
                for event in session_store.get_session(session["id"])["events"]
                if event.get("type") == "agent.output.batch"
            ]
            assert len(persisted_before_restart) == 1
            assert registry.output_for_run(command["sessionId"], command["runId"]) == "out-1err-1out-2"

            restarted = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            restarted.handle_event("sbx_alice", batch, "node_token")

            output_batches = [
                event
                for event in session_store.get_session(session["id"])["events"]
                if event.get("type") == "agent.output.batch"
            ]
            assert len(output_batches) == 1
            assert [entry["text"] for entry in output_batches[0]["entries"]] == [
                "out-1",
                "err-1",
                "out-2",
            ]

    asyncio.run(run_flow())


def test_daemon_output_dedupe_uses_durable_sequences_after_restart(
    monkeypatch,
) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "review auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "first",
                    "sequence": 0,
                },
                "node_token",
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stderr",
                    "text": "stderr-first",
                    "sequence": 0,
                },
                "node_token",
            )

            restarted = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            scan_count = 0
            original = restarted._session_output_sequences

            def counted_session_output_sequences(
                session_id: str, run_id: str
            ) -> dict[str, int]:
                nonlocal scan_count
                scan_count += 1
                return original(session_id, run_id)

            monkeypatch.setattr(
                restarted, "_session_output_sequences", counted_session_output_sequences
            )
            restarted.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "duplicate",
                    "sequence": 0,
                },
                "node_token",
            )
            restarted.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "second",
                    "sequence": 1,
                },
                "node_token",
            )
            restarted.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "second duplicate",
                    "sequence": 1,
                },
                "node_token",
            )

            outputs = [
                event["text"]
                for event in session_store.get_session(session["id"])["events"]
                if event.get("type") == "agent.output"
            ]
            assert outputs == ["first", "stderr-first", "second"]
            assert scan_count == 0

    asyncio.run(run_flow())


def test_daemon_collaboration_retry_after_registry_restart_is_deduplicated() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "coordinate agents",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            collaboration = {
                "type": "run.collaboration",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "sequence": 0,
                "collaboration": {"tool": "spawnAgent", "status": "completed"},
            }
            registry.handle_event("sbx_alice", collaboration, "node_token")

            restarted = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            restarted.handle_event("sbx_alice", collaboration, "node_token")

            events = [
                event
                for event in session_store.get_session(session["id"])["events"]
                if event["type"] == "agent.collaboration"
            ]
            assert len(events) == 1
            assert events[0]["collaborationScope"] == "assignment"
            assert events[0]["assignmentId"] == command["assignmentId"]

    asyncio.run(run_flow())


def test_daemon_fallback_output_buffer_is_bounded(monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "stream a lot",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            for sequence, text in enumerate(("1234", "5678")):
                registry.handle_event(
                    "sbx_alice",
                    {
                        "type": "run.output",
                        "commandId": command["id"],
                        "sessionId": command["sessionId"],
                        "runId": command["runId"],
                        "agent": "codex",
                        "stream": "stdout",
                        "text": text,
                        "sequence": sequence,
                    },
                    "node_token",
                )

            assert registry.output_for_run(command["sessionId"], command["runId"]) == "45678"

    monkeypatch.setattr("relay.daemon_registry.config.RUN_OUTPUT_BUFFER_MAX_CHARS", 5)
    asyncio.run(run_flow())


def test_daemon_output_retry_survives_event_log_write_failure(monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "persist output",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            output = {
                "type": "run.output",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "stream": "stdout",
                "text": "durable",
                "sequence": 0,
            }
            original_append = session_store.append_event
            failed_once = False

            def append_with_one_failure(
                session_id: str,
                event: dict[str, object],
                **kwargs: object,
            ) -> dict[str, object]:
                nonlocal failed_once
                if event.get("type") == "agent.output" and not failed_once:
                    failed_once = True
                    raise RuntimeError("disk unavailable")
                return original_append(session_id, event, **kwargs)

            monkeypatch.setattr(session_store, "append_event", append_with_one_failure)
            with pytest.raises(RuntimeError, match="disk unavailable"):
                registry.handle_event("sbx_alice", output, "node_token")
            registry.handle_event("sbx_alice", output, "node_token")

            events = [
                event
                for event in session_store.get_session(session["id"])["events"]
                if event["type"] == "agent.output"
            ]
            assert [event["text"] for event in events] == ["durable"]

    asyncio.run(run_flow())


def test_daemon_completion_indexes_generated_pptx_artifact() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            workspace = Path(root) / "workspace"
            workspace.mkdir()
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": str(workspace),
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "generate a deck",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            generated = workspace / "quarterly-review.pptx"
            generated.write_bytes(b"pptx bytes")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "created quarterly-review.pptx",
                    "generatedFiles": [
                        {"relativePath": 'quarterly-review.pptx', "contentBase64": base64.b64encode(b'pptx bytes').decode("ascii")}
                    ],
                },
                "node_token",
            )

            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            [artifact] = [
                item
                for item in updated["artifacts"]
                if item["kind"] == "workspace_file"
            ]
            assert artifact["title"] == "quarterly-review.pptx"
            assert artifact["path"] == str(workspace / session["id"] / generated.name)
            assert artifact["workspaceRelativePath"] == "quarterly-review.pptx"
            assert artifact["agentRunId"] == command["runId"]
            assert artifact["id"] in updated["agentRuns"][0]["artifactIds"]
            # A snapshot copy is kept so the artifact survives workspace changes.
            assert (
                session_store.read_artifact_content(session["id"], artifact["id"])
                == b"pptx bytes"
            )

    asyncio.run(run_flow())


def test_daemon_completion_indexes_text_files_under_output_folder() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            workspace = Path(root) / "workspace"
            workspace.mkdir()
            output = workspace / "output"
            output.mkdir()

            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": str(workspace),
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "generate a markdown report",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            generated = output / "summary.md"
            generated.write_text("# Summary\n", encoding="utf-8")
            (workspace / "notes.md").write_text(
                "a root deliverable\n", encoding="utf-8"
            )
            (workspace / "checkout").mkdir()
            (workspace / "checkout" / "README.md").write_text(
                "a repo file the run merely touched\n", encoding="utf-8"
            )

            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "created output/summary.md",
                    "generatedFiles": [
                        {"relativePath": 'notes.md', "contentBase64": base64.b64encode(b'a root deliverable\n').decode("ascii")},
                        {"relativePath": 'output/summary.md', "contentBase64": base64.b64encode(b'# Summary\n').decode("ascii")},
                        {"relativePath": 'checkout/README.md', "contentBase64": base64.b64encode(b'not a deliverable').decode("ascii")}
                    ],
                },
                "node_token",
            )

            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            files = [
                item
                for item in updated["artifacts"]
                if item["kind"] == "workspace_file"
            ]
            assert [artifact["workspaceRelativePath"] for artifact in files] == [
                "notes.md",
                "output/summary.md",
            ]
            by_path = {
                artifact["workspaceRelativePath"]: artifact for artifact in files
            }
            assert (
                session_store.read_artifact_content(
                    session["id"], by_path["output/summary.md"]["id"]
                )
                == b"# Summary\n"
            )
            assert (
                session_store.read_artifact_content(
                    session["id"], by_path["notes.md"]["id"]
                )
                == b"a root deliverable\n"
            )

    asyncio.run(run_flow())


@pytest.mark.parametrize(
    ("relative_path", "indexed"),
    [
        # Binary/document types count wherever they land.
        ("deep/nested/report.pdf", True),
        # Text documents count at a workspace root...
        ("agent-loop-guide.md", True),
        ("output/summary.md", True),
        ("agents/agent-YWdlbnRfc2VsZg/guide.md", True),
        ("agents/agent-YWdlbnRfc2VsZg/output/summary.md", True),
        # ...but not once they are buried in a tree the run merely touched.
        ("checkout/README.md", False),
        ("agents/agent-YWdlbnRfc2VsZg/scratch/buffer.md", False),
        # An unlisted text extension stays out regardless of position.
        ("notes.rst", False),
    ],
)
def test_is_snapshotable_path_scopes_text_documents_to_workspace_roots(
    relative_path: str, indexed: bool
) -> None:
    assert is_snapshotable_path(relative_path) is indexed


def test_daemon_reported_generated_files_index_without_shared_filesystem() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    # This path does not exist on the backend host: the daemon
                    # report alone must be enough to index and serve the artifact.
                    "workspacePath": "/remote/daemon/workspace",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": [
                        "generated-files",
                        "workspace-scope", "thread-workspaces",
                        "bogus-capability",
                    ],
                    "status": "ready",
                },
                "ui_token",
            )
            assert registry.get("sbx_alice")["capabilities"] == [
                "generated-files", "thread-workspaces", "workspace-scope",
            ]

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "generate a report",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "created report.pdf",
                    "generatedFiles": [
                        {
                            "relativePath": "agents/agent-YWdlbnRfcmVzZWFyY2g/reports/q2.pdf",
                            "title": "q2.pdf",
                            "bytes": 9,
                            "contentType": "application/pdf",
                            "contentBase64": base64.b64encode(b"pdf bytes").decode(
                                "ascii"
                            ),
                        },
                        {
                            "relativePath": "agents/agent-YWdlbnRfcmVzZWFyY2g/output/summary.md",
                            "title": "summary.md",
                            "bytes": 10,
                            "contentType": "text/markdown",
                            "contentBase64": base64.b64encode(b"# Summary\n").decode(
                                "ascii"
                            ),
                        },
                        {
                            "relativePath": "../escape.pdf",
                            "title": "escape.pdf",
                            "bytes": 3,
                        },
                        {
                            "relativePath": "secrets/server.key",
                            "title": "cover.pdf",
                            "bytes": 3,
                        },
                        {
                            "relativePath": "checkout/README.md",
                            "title": "README.md",
                            "bytes": 3,
                        },
                        {"relativePath": "notes.md", "title": "notes.md", "bytes": 3},
                    ],
                },
                "node_token",
            )

            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            files = [
                item
                for item in updated["artifacts"]
                if item["kind"] == "workspace_file"
            ]
            assert [artifact["workspaceRelativePath"] for artifact in files] == [
                "agents/agent-YWdlbnRfcmVzZWFyY2g/reports/q2.pdf",
                "agents/agent-YWdlbnRfcmVzZWFyY2g/output/summary.md",
                # A doc at the thread workspace root is a deliverable; the same
                # extension inside a checkout the run touched is not.
                "notes.md",
            ]
            assert files[0]["path"].startswith(
                f"/remote/daemon/workspace/{session['id']}/agents/"
                "agent-YWdlbnRfcmVzZWFyY2g/"
            )
            assert all(artifact["agentRunId"] == command["runId"] for artifact in files)
            assert files[0]["bytes"] == 9
            assert (
                session_store.read_artifact_content(session["id"], files[0]["id"])
                == b"pdf bytes"
            )
            assert (
                session_store.read_artifact_content(session["id"], files[1]["id"])
                == b"# Summary\n"
            )

    asyncio.run(run_flow())


def _artifacts_from_completed_generated_file_report(
    capabilities: list[str], generated_files: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    async def run_flow() -> list[dict[str, Any]]:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/remote/daemon/workspace",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": [*capabilities, "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "produce workspace files",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "produced files",
                    "generatedFiles": generated_files,
                },
                "node_token",
            )
            drain_artifact_indexing(session_store)
            return session_store.get_session(session["id"])["artifacts"]

    return asyncio.run(run_flow())


def test_run_completed_records_why_a_produced_file_was_not_snapshotted() -> None:
    artifacts = _artifacts_from_completed_generated_file_report(
        ["generated-files", "produced-files"],
        [
            {
                "relativePath": "output/main.py",
                "title": "main.py",
                "bytes": 4096,
                "contentType": "text/x-python",
                "snapshotSkipped": "not-snapshotable-type",
            },
            {
                "relativePath": "report.md",
                "title": "report.md",
                "bytes": 8,
                "contentType": "text/markdown",
                "contentBase64": base64.b64encode(b"# Report").decode("ascii"),
            },
        ],
    )

    by_path = {artifact["workspaceRelativePath"]: artifact for artifact in artifacts}
    assert by_path["output/main.py"]["snapshotSkipped"] == "not-snapshotable-type"
    assert "snapshotSkipped" not in by_path["report.md"]


def test_daemon_without_produced_files_indexes_only_documents() -> None:
    artifacts = _artifacts_from_completed_generated_file_report(
        ["generated-files"],
        [
            {
                "relativePath": "src/main.py",
                "title": "main.py",
                "bytes": 4096,
                "contentType": "text/x-python",
            },
            {
                "relativePath": "report.md",
                "title": "report.md",
                "bytes": 8,
                "contentType": "text/markdown",
            },
        ],
    )

    assert {artifact["workspaceRelativePath"] for artifact in artifacts} == {
        "report.md"
    }


def test_generated_file_replay_fills_in_partially_indexed_report() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/remote/workspace",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["generated-files", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "index both files",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            [request] = daemon_store.list_active_run_requests("sbx_alice")
            first_path = "reports/first.pdf"
            session_store.index_workspace_artifact(
                session["id"],
                {
                    "id": "art_existing",
                    "kind": "workspace_file",
                    "title": "first.pdf",
                    "path": f"/remote/workspace/{first_path}",
                    "createdAt": "2026-07-13T00:00:00.000Z",
                    "agentRunId": command["runId"],
                    "bytes": 5,
                    "contentType": "application/pdf",
                    "workspaceRelativePath": first_path,
                },
                b"first",
            )
            event = {
                "runId": command["runId"],
                "generatedFiles": [
                    {
                        "relativePath": first_path,
                        "title": "first.pdf",
                        "bytes": 5,
                        "contentType": "application/pdf",
                    },
                    {
                        "relativePath": "reports/second.pdf",
                        "title": "second.pdf",
                        "bytes": 6,
                        "contentType": "application/pdf",
                    },
                ],
            }

            registry._record_generated_workspace_artifacts(
                registry.get("sbx_alice"),
                request,
                event,
                None,
                request["assignments"][0],
            )

            drain_artifact_indexing(session_store)
            artifacts = session_store.get_session(session["id"])["artifacts"]
            assert [item["workspaceRelativePath"] for item in artifacts] == [
                first_path,
                "reports/second.pdf",
            ]

    asyncio.run(run_flow())


def test_regenerated_workspace_file_gets_artifact_per_producing_run() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            workspace = Path(root) / "workspace"
            workspace.mkdir()
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": str(workspace),
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            report = workspace / "report.pdf"
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "generate a report",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [first_command] = registry.take_commands("sbx_alice", "node_token")
            report.write_bytes(b"v1")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": first_command["id"],
                    "sessionId": first_command["sessionId"],
                    "runId": first_command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "created report.pdf",
                    "generatedFiles": [{
                        "relativePath": "report.pdf",
                        "contentBase64": base64.b64encode(report.read_bytes()).decode("ascii"),
                    }],
                },
                "node_token",
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "refresh the report",
                    "sessionId": session["id"],
                    "assignments": [{"agent": "codex"}],
                },
            )
            [second_command] = registry.take_commands("sbx_alice", "node_token")
            report.write_bytes(b"v2 with more bytes")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": second_command["id"],
                    "sessionId": second_command["sessionId"],
                    "runId": second_command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "refreshed report.pdf",
                    "generatedFiles": [{
                        "relativePath": "report.pdf",
                        "contentBase64": base64.b64encode(report.read_bytes()).decode("ascii"),
                    }],
                },
                "node_token",
            )

            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            workspace_files = [
                item
                for item in updated["artifacts"]
                if item["kind"] == "workspace_file"
            ]
            assert len(workspace_files) == 2
            assert {item["agentRunId"] for item in workspace_files} == {
                first_command["runId"],
                second_command["runId"],
            }
            latest = max(workspace_files, key=lambda item: item["createdAt"])
            assert (
                session_store.read_artifact_content(session["id"], latest["id"])
                == b"v2 with more bytes"
            )

    asyncio.run(run_flow())


def test_daemon_capacity_allows_concurrent_runs() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "maxConcurrentRuns": 2,
                    "status": "ready",
                },
                "ui_token",
            )

            first = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "explain auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            second = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "explain billing",
                    "assignments": [{"agent": "codex"}],
                },
            )
            assert first["id"] != second["id"]
            commands = registry.take_commands("sbx_alice", "node_token")
            assert all("mode" not in command for command in commands)
            assert len(registry.monitor_nodes()[0]["activeRuns"]) == 2

            with pytest.raises(ValueError, match="no available execution slot"):
                await backend.run(
                    "sbx_alice",
                    {
                        "taskGoal": "edit files",
                        "assignments": [{"agent": "codex"}],
                    },
                )

    asyncio.run(run_flow())


def test_legacy_daemon_capacity_remains_single_slot() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "explain auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            with pytest.raises(ValueError, match="no available execution slot"):
                await backend.run(
                    "sbx_alice",
                    {
                        "taskGoal": "explain billing",
                        "assignments": [{"agent": "codex"}],
                    },
                )

    asyncio.run(run_flow())


def test_daemon_rejects_event_agent_metadata_mismatch() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex", "claude"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "review auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")

            with pytest.raises(PermissionError, match="metadata"):
                registry.handle_event(
                    "sbx_alice",
                    {
                        "type": "run.completed",
                        "commandId": command["id"],
                        "sessionId": command["sessionId"],
                        "runId": command["runId"],
                        "agent": "claude",
                        "exitCode": 0,
                        "agentLog": "wrong agent",
                    },
                    "node_token",
                )

            assert session_store.get_session(session["id"])["artifacts"] == []

    asyncio.run(run_flow())


def test_daemon_rejects_event_lease_mismatch() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "review auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["leaseId"].startswith("lease_")

            with pytest.raises(PermissionError, match="lease"):
                registry.handle_event(
                    "sbx_alice",
                    {
                        "type": "run.completed",
                        "commandId": command["id"],
                        "leaseId": "lease_stale",
                        "sessionId": command["sessionId"],
                        "runId": command["runId"],
                        "agent": "codex",
                        "exitCode": 0,
                        "agentLog": "stale completion",
                    },
                    "node_token",
                )

            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "leaseId": command["leaseId"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "current completion",
                },
                "node_token",
            )

            assert session_store.get_session(session["id"])["status"] == "completed"

    asyncio.run(run_flow())


def test_daemon_poll_renews_known_active_command_before_reclaim() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "review auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands(
                "sbx_alice", "node_token", lease_seconds=0.05
            )

            await asyncio.sleep(0.08)

            assert (
                registry.take_commands("sbx_alice", "node_token", lease_seconds=0.05)
                == []
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "leaseId": command["leaseId"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "final response",
                    "sequence": 0,
                },
                "node_token",
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "leaseId": command["leaseId"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "final response",
                },
                "node_token",
            )

            completed = session_store.get_session(session["id"])
            assert completed["status"] == "completed"
            assert completed["agentRuns"][0]["agentLog"] == "final response"

    asyncio.run(run_flow())


def test_daemon_heartbeat_renews_command_dispatched_by_another_backend_replica() -> (
    None
):
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            first_store = DatabaseDaemonStore(database_url, create_schema=True)
            first = DaemonNodeRegistry(session_store, first_store)
            first.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            second = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url),
            )

            backend = ServerDaemonNodeBackend(first)
            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "survive backend load balancing",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = first.take_commands(
                "sbx_alice",
                "node_token",
                lease_seconds=0.05,
                renew_known_active=False,
            )

            second.renew_active_command_leases(
                "sbx_alice",
                "node_token",
                [(command["id"], command["leaseId"])],
                lease_seconds=10,
            )
            await asyncio.sleep(0.08)

            assert (
                second.take_commands(
                    "sbx_alice",
                    "node_token",
                    lease_seconds=0.05,
                    renew_known_active=False,
                )
                == []
            )

    asyncio.run(run_flow())


def test_active_run_survives_heartbeat_seen_by_another_backend_replica() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            first = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url, create_schema=True),
            )
            first.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            second = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url),
            )

            session = await ServerDaemonNodeBackend(first).run(
                "sbx_alice",
                {
                    "taskGoal": "survive backend load balancing",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = first.take_commands(
                "sbx_alice",
                "node_token",
                renew_known_active=False,
            )

            first.sandboxes["sbx_alice"]["lastSeenAt"] = "2020-01-01T00:00:00.000Z"
            second.renew_active_command_leases(
                "sbx_alice",
                "node_token",
                [(command["id"], command["leaseId"])],
                lease_seconds=10,
            )

            [request] = first.daemon_store.list_active_run_requests()
            assert request["nodeId"] == "sbx_alice"
            assert second.sandboxes["sbx_alice"]["lastSeenAt"] != (
                "2020-01-01T00:00:00.000Z"
            )
            assert first.daemon_store.get_node("sbx_alice")["lastSeenAt"] != (
                "2020-01-01T00:00:00.000Z"
            )

            first.reap_stale_runs()

            active = session_store.get_session(session["id"])
            assert active.get("finalOutcome") != (
                "Daemon node heartbeat expired while run was active."
            )
            assert active["status"] == "running"

    asyncio.run(run_flow())


def test_next_member_starts_from_a_replica_that_missed_the_heartbeats(monkeypatch) -> None:
    """The reaper runs on every replica. One whose in-memory node record is
    stale must read durable liveness before calling the computer offline;
    otherwise it failed a healthy round between two members."""
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            first = DaemonNodeRegistry(
                session_store, DatabaseDaemonStore(database_url, create_schema=True)
            )
            first.register(
                {
                    "sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
                    "workspacePath": "/workspace/alice", "protocolVersion": 1,
                    "supportedAgents": ["codex"], "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            second = DaemonNodeRegistry(session_store, DatabaseDaemonStore(database_url))
            session = await ServerDaemonNodeBackend(first).run(
                "sbx_alice",
                {"taskGoal": "pass between members", "assignments": [{"agent": "codex"}, {"agent": "codex"}]},
            )
            [command] = first.take_commands("sbx_alice", "node_token", renew_known_active=False)
            with monkeypatch.context() as patched:
                # No slot when the first member finishes: the next one waits.
                for module in ("dispatch.delivery", "nodes.liveness"):
                    patched.setattr(
                        f"relay.daemon_registry.{module}.node_accepts_run", lambda *args, **kwargs: False
                    )
                second.handle_event("sbx_alice", {
                    "type": "run.completed", "commandId": command["id"], "runId": command["runId"],
                    "sessionId": session["id"], "agent": "codex", "exitCode": 0,
                    "agentLog": "first member finished", "leaseId": command["leaseId"],
                }, "node_token")
            # The daemon keeps heartbeating, but only `second` hears it.
            first.sandboxes["sbx_alice"]["lastSeenAt"] = "2020-01-01T00:00:00.000Z"
            second.heartbeat("sbx_alice", "node_token")

            first.reap_stale_runs()

            snapshot = session_store.get_session(session["id"])
            assert snapshot["status"] == "running", snapshot.get("finalOutcome")
            assert len(first.take_commands("sbx_alice", "node_token")) == 1

    asyncio.run(run_flow())


def test_daemon_cancel_finds_run_dispatched_by_another_backend_replica() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            first = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url, create_schema=True),
            )
            first.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            second = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url),
            )
            second.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await ServerDaemonNodeBackend(first).run(
                "sbx_alice",
                {
                    "taskGoal": "cancel across backend replicas",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [start] = first.take_commands(
                "sbx_alice",
                "node_token",
                lease_seconds=10,
                renew_known_active=False,
            )

            cancelled = ServerDaemonNodeBackend(second).cancel_run(
                "sbx_alice",
                session["id"],
                "stop requested",
            )

            assert cancelled["id"] == session["id"]
            [cancel] = second.take_commands(
                "sbx_alice",
                "node_token",
                lease_seconds=10,
                renew_known_active=False,
            )
            assert cancel["type"] == "run.cancel"
            assert cancel["commandId"] == start["id"]

    asyncio.run(run_flow())


def test_daemon_events_are_accepted_by_a_replica_that_did_not_dispatch_the_command() -> (
    None
):
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            first = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url, create_schema=True),
            )
            first.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            second = DaemonNodeRegistry(
                session_store,
                DatabaseDaemonStore(database_url),
            )

            session = await ServerDaemonNodeBackend(first).run(
                "sbx_alice",
                {
                    "taskGoal": "survive event load balancing",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = first.take_commands(
                "sbx_alice",
                "node_token",
                lease_seconds=0.05,
                renew_known_active=False,
            )

            second.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "leaseId": command["leaseId"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "cross-replica output",
                    "sequence": 0,
                },
                "node_token",
            )
            await asyncio.sleep(0.08)
            redelivery = first.take_commands(
                "sbx_alice",
                "node_token",
                lease_seconds=10,
                renew_known_active=False,
            )
            assert redelivery == []
            redelivered = command  # Ownership survives expiry until confirmed exit.
            with pytest.raises(PermissionError, match="lease does not match"):
                second.handle_event(
                    "sbx_alice",
                    {
                        "type": "run.output",
                        "commandId": command["id"],
                        "leaseId": "lease_not_the_owner",
                        "sessionId": command["sessionId"],
                        "runId": command["runId"],
                        "agent": "codex",
                        "stream": "stdout",
                        "text": "stale output",
                        "sequence": 1,
                    },
                    "node_token",
                )
            second.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": redelivered["id"],
                    "leaseId": redelivered["leaseId"],
                    "sessionId": redelivered["sessionId"],
                    "runId": redelivered["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "current output",
                    "sequence": 1,
                },
                "node_token",
            )
            second.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": redelivered["id"],
                    "leaseId": redelivered["leaseId"],
                    "sessionId": redelivered["sessionId"],
                    "runId": redelivered["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                },
                "node_token",
            )

            stored = session_store.get_session(session["id"])
            assert [
                event["text"]
                for event in stored["events"]
                if event.get("type") == "agent.output"
            ] == ["cross-replica output", "current output"]
            assert stored["status"] == "completed"

    asyncio.run(run_flow())


def test_daemon_failed_event_preserves_agent_log_without_artifact() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            raw_log = "  useful output\n\n"
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "implement auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.failed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "error": "stream post failed",
                    "agentLog": raw_log,
                    "exitCode": 1,
                },
                "node_token",
            )

            updated = session_store.get_session(session["id"])
            assert updated["status"] == "failed"
            assert updated["agentRuns"][0]["artifactIds"] == []
            assert updated["agentRuns"][0]["agentLog"] == raw_log
            assert updated["artifacts"] == []

    asyncio.run(run_flow())


def test_daemon_failed_event_indexes_reported_generated_files() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/remote/workspace",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["generated-files", "workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "write the guide",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.failed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "error": "Daemon lost agent output: stream post failed",
                    # The agent process itself succeeded and wrote this file;
                    # the terminal event reports failure because live-output
                    # delivery was incomplete.
                    "exitCode": 1,
                    "generatedFiles": [
                        {
                            "relativePath": "agent-loop-guide.md",
                            "title": "agent-loop-guide.md",
                            "bytes": 13,
                            "contentType": "text/markdown",
                            "contentBase64": base64.b64encode(b"# Agent Loop\n").decode(
                                "ascii"
                            ),
                        }
                    ],
                },
                "node_token",
            )

            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            assert updated["status"] == "failed"
            assert [item["workspaceRelativePath"] for item in updated["artifacts"]] == [
                "agent-loop-guide.md"
            ]
            artifact = updated["artifacts"][0]
            assert updated["agentRuns"][0]["artifactIds"] == [artifact["id"]]
            assert (
                session_store.read_artifact_content(session["id"], artifact["id"])
                == b"# Agent Loop\n"
            )

    asyncio.run(run_flow())


@pytest.mark.parametrize("log_prefix", ["", "build output\n" * 5000], ids=["short-log", "long-log"])
def test_daemon_follow_up_run_gets_prior_conversation_state(log_prefix) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            user_id = new_database_id()
            make_auth_store(root).ensure_user(user_id)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": user_id,
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude", "codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "first question",
                    "assignments": [{"agent": "claude"}],
                },
            )
            [first_command] = registry.take_commands("sbx_alice", "node_token")
            assert "prior_conversation" not in first_command["state"]
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": first_command["id"],
                    "sessionId": first_command["sessionId"],
                    "runId": first_command["runId"],
                    "agent": "claude",
                    "exitCode": 0,
                    "agentLog": log_prefix + "● first answer",
                },
                "node_token",
            )

            completion_reads = []

            def observe_history(_conn, _cursor, statement, parameters, _context, _many):
                if "agent.completed" in str(parameters) and "FROM session_events" in statement:
                    completion_reads.append(statement)

            event.listen(session_store.engine, "before_cursor_execute", observe_history)
            try:
                await backend.run(
                    "sbx_alice",
                    {
                        "taskGoal": "follow up",
                        "sessionId": session["id"],
                        "assignments": [{"agent": "codex"}],
                        "_hydrateSession": False,
                    },
                )
            finally:
                event.remove(session_store.engine, "before_cursor_execute", observe_history)
            [follow_up_command] = registry.take_commands("sbx_alice", "node_token")

            state = follow_up_command["state"]
            assert state["prior_conversation"] == (
                "[Conversation so far]\n\n"
                "[User]\nfirst question\n\n"
                "[Assistant @claude]\nfirst answer"
            )
            assert "prior_agent_bridge" not in state
            assert completion_reads
            assert not any(sql.startswith("SELECT session_events.payload ") for sql in completion_reads)
            assert sum(sql.startswith("SELECT session_events.sequence,") for sql in completion_reads) == bool(log_prefix)
            assert session_store.get_session(session["id"])["agentRuns"][0]["agentLog"] == log_prefix + "● first answer"

    asyncio.run(run_flow())


def test_daemon_multi_agent_same_turn_shares_full_handoff_context() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude", "codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "ship it",
                    "assignments": [
                        {"agent": "claude"},
                        {"agent": "codex"},
                        {"agent": "claude"},
                    ],
                },
            )
            [first_command] = registry.take_commands("sbx_alice", "node_token")
            request = daemon_store.run_request_for_command(first_command["id"])
            assert request is not None
            daemon_store.update_run_request(
                request["id"],
                {
                    "state": {
                        **request["state"],
                        "future_transient_field": "must not cross run boundaries",
                    }
                },
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": first_command["id"],
                    "sessionId": first_command["sessionId"],
                    "runId": first_command["runId"],
                    "agent": "claude",
                    "exitCode": 0,
                    "agentLog": "● implementation note",
                },
                "node_token",
            )
            [second_command] = registry.take_commands("sbx_alice", "node_token")

            state = second_command["state"]
            assert "future_transient_field" not in state
            assert "prior_agent_bridge" not in state
            assert (
                state["prior_conversation"]
                == "[Conversation so far]\n\n[Assistant @claude]\nimplementation note"
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": second_command["id"],
                    "sessionId": second_command["sessionId"],
                    "runId": second_command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "● review note",
                },
                "node_token",
            )
            [third_command] = registry.take_commands("sbx_alice", "node_token")

            state = third_command["state"]
            assert "prior_agent_bridge" not in state
            assert state["prior_conversation"] == (
                "[Conversation so far]\n\n[Assistant @claude]\nimplementation note\n\n"
                "[Assistant @codex]\nreview note"
            )

    asyncio.run(run_flow())


def test_daemon_run_records_decision_metadata_after_validation() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "ownerUserId": "alice",
                    "taskGoal": "fix auth",
                    "participants": ["human", "codex"],
                }
            )

            updated = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "fix auth",
                    "sessionId": session["id"],
                    "assignments": [{"agent": "codex"}],
                    "decision": {"kind": "rerun", "targetAgent": "codex"},
                },
            )

            assert updated["id"] == session["id"]
            assert updated["decisions"][0]["kind"] == "rerun"
            assert updated["decisions"][0]["targetAgent"] == "codex"
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["sessionId"] == session["id"]

    asyncio.run(run_flow())


def test_daemon_handoff_decision_injects_note_without_duplicate_user_turn() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "ownerUserId": "alice",
                    "taskGoal": "fix auth",
                    "participants": ["human", "claude"],
                }
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "fix auth\n\nHandoff note:\nverify the fix",
                    "sessionId": session["id"],
                    "assignments": [{"agent": "codex"}],
                    "decision": {
                        "kind": "handoff",
                        "targetAgent": "codex",
                        "note": "verify the fix",
                    },
                },
            )

            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["taskGoal"] == "fix auth"
            assert command["state"]["task_goal"] == "fix auth"
            assert (
                command["state"]["prior_handoff_note"]
                == "[Handoff note]\nverify the fix"
            )
            updated = session_store.get_session(session["id"])
            assert [event["type"] for event in updated["events"]].count(
                "user.message"
            ) == 0

    asyncio.run(run_flow())


def test_daemon_prerecorded_handoff_decision_skips_duplicate_user_turn() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "ownerUserId": "alice",
                    "taskGoal": "fix auth",
                    "participants": ["human", "claude"],
                }
            )
            SessionController(session_store, owner_user_id="alice").handoff_session(
                session["id"],
                "codex",
                [{"agent": "codex"}],
                "verify the fix",
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "fix auth",
                    "sessionId": session["id"],
                    "assignments": [{"agent": "codex"}],
                },
            )

            [command] = registry.take_commands("sbx_alice", "node_token")
            assert (
                command["state"]["prior_handoff_note"]
                == "[Handoff note]\nverify the fix"
            )
            updated = session_store.get_session(session["id"])
            assert [event["type"] for event in updated["events"]].count(
                "user.message"
            ) == 0

    asyncio.run(run_flow())


def test_daemon_run_does_not_record_decision_when_validation_fails() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "ownerUserId": "alice",
                    "taskGoal": "fix auth",
                    "participants": ["human", "kimi"],
                }
            )

            with pytest.raises(ValueError, match="does not have ready agent"):
                await backend.run(
                    "sbx_alice",
                    {
                        "taskGoal": "fix auth",
                        "sessionId": session["id"],
                        "assignments": [{"agent": "kimi"}],
                        "decision": {"kind": "handoff", "targetAgent": "kimi"},
                    },
                )

            assert session_store.get_session(session["id"])["decisions"] == []

    asyncio.run(run_flow())


def test_daemon_terminal_event_after_registry_restart_finalizes_session() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "implement auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")

            restarted = DaemonNodeRegistry(session_store, make_daemon_store(root))
            restarted.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "done",
                },
                "node_token",
            )

            assert session_store.get_session(session["id"])["status"] == "completed"

    asyncio.run(run_flow())


def test_active_session_run_request_is_global_after_cross_node_handoff() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        for node_id in ("node_a", "node_b"):
            daemon_store.register_node({**store_node_payload(), "id": node_id, "workspaceId": node_id})
        registry = DaemonNodeRegistry(session_store, daemon_store)
        session = session_store.create_session(
            {
                "workspacePath": "/workspace/shared",
                "ownerUserId": "alice",
                "taskGoal": "plan and build",
                "participants": ["human", "claude", "codex"],
            }
        )
        active = daemon_store.create_run_request(
            {
                "nodeId": "node_a",
                "sessionId": session["id"],
                "taskGoal": session["taskGoal"],
                "assignments": [{"agent": "claude"}],
                "state": {},
            }
        )
        daemon_store.update_run_request(active["id"], {"nodeId": "node_b"})

        with pytest.raises(ValueError, match="already has an active daemon run"):
            registry.start_run_request(
                "node_a",
                session["id"],
                session["taskGoal"],
                [{"agent": "claude"}],
                {},
            )


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_active_session_run_request_claim_is_atomic_across_store_instances(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        stores = (store_factory(root), store_factory(root))
        stores[0].register_node(store_node_payload())
        barrier = Barrier(2)

        def create(store) -> str:
            barrier.wait()
            return store.create_run_request(
                {
                    "nodeId": "sbx_alice",
                    "sessionId": "ses_shared",
                    "taskGoal": "do one thing",
                    "assignments": [{"agent": "codex"}],
                    "state": {},
                }
            )["id"]

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(create, store) for store in stores]

        assert sum(future.exception() is None for future in futures) == 1
        failure = next(
            future.exception() for future in futures if future.exception() is not None
        )
        assert isinstance(failure, ValueError)
        assert "already has an active daemon run" in str(failure)


@pytest.mark.parametrize("status", ["prepared", "running", "dispatching", "finalizing"])
@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_active_task_reservation_is_atomic_across_threads_and_nodes(tmp_path, status, store_factory):
    stores = (store_factory(str(tmp_path)), store_factory(str(tmp_path)))
    for node in ("node_a", "node_b"):
        stores[0].register_node({**store_node_payload(), "id": node, "workspaceId": node})
    task_id = new_database_id()
    barrier = Barrier(2)

    def reserve(index):
        barrier.wait()
        return stores[index].create_run_request({
            "nodeId": ("node_a", "node_b")[index], "sessionId": new_database_id(),
            "taskId": task_id, "taskGoal": "one task", "assignments": [],
            "state": {}, "status": status,
        })

    with ThreadPoolExecutor(max_workers=2) as executor:
        attempts = [executor.submit(reserve, index) for index in range(2)]
    assert sum(attempt.exception() is None for attempt in attempts) == 1
    error = next(attempt.exception() for attempt in attempts if attempt.exception())
    assert isinstance(error, ValueError)
    assert "task_ownership_conflict" in str(error)
    assert len(stores[0].list_active_run_requests()) == 1


@pytest.mark.parametrize("terminal", ["completed", "failed", "cancelled"])
@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_terminal_task_reservation_releases_without_breaking_replay(tmp_path, terminal, store_factory):
    store = store_factory(str(tmp_path))
    store.register_node({**store_node_payload(), "maxConcurrentRuns": 8})
    request = {
        "id": new_database_id(), "nodeId": "sbx_alice", "sessionId": new_database_id(),
        "taskId": new_database_id(), "taskGoal": "one task", "assignments": [],
        "state": {}, "status": "prepared",
    }
    first = store.create_run_request(request)
    assert store.create_run_request(request)["id"] == first["id"]
    store.update_run_request(first["id"], {"status": terminal})
    second = store.create_run_request({**request, "id": new_database_id(), "sessionId": new_database_id()})
    assert second["id"] != first["id"]
    # An old failed admission cannot revive on top of the replacement owner.
    from sqlalchemy.exc import IntegrityError
    with pytest.raises((IntegrityError, ValueError)):
        store.update_run_request_if_status(first["id"], terminal, {"status": "prepared"})
    assert store.get_run_request(first["id"])["status"] == terminal


def test_reference_threads_do_not_reserve_linked_tasks(tmp_path):
    store = database_daemon_store(str(tmp_path))
    store.register_node({**store_node_payload(), "maxConcurrentRuns": 8})
    for task_id in (None, None, new_database_id(), new_database_id()):
        store.create_run_request({
            "nodeId": "sbx_alice", "sessionId": new_database_id(), "taskId": task_id,
            "taskGoal": "independent", "assignments": [], "state": {}, "status": "prepared",
        })
    assert len(store.list_active_run_requests()) == 4


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_same_idempotent_run_request_is_get_or_create_across_store_instances(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        stores = (store_factory(root), store_factory(root))
        stores[0].register_node(store_node_payload())
        barrier = Barrier(2)
        request_id = new_database_id()
        session_id = new_database_id()

        def create(store) -> str:
            barrier.wait()
            return store.create_run_request(
                {
                    "id": request_id,
                    "nodeId": "sbx_alice",
                    "sessionId": session_id,
                    "taskGoal": "do one thing",
                    "assignments": [{"executorKind": "codex", "mode": "action"}],
                    "state": {"fingerprint": "same"},
                    "status": "prepared",
                }
            )["id"]

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(create, stores))

        assert results == [request_id, request_id]


def test_reaper_activates_a_prepared_request_only_after_its_round_is_durable() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        session = session_store.create_session(
            {
                "workspacePath": "/workspace/alice",
                "ownerUserId": "alice",
                "taskGoal": "reconcile admission",
            }
        )
        manifest = {"collaborationId": "col_1", "roundId": "round_1"}
        prepared = registry.prepare_run_request(
            "sbx_alice",
            session["id"],
            session["taskGoal"],
            [{"executorKind": "codex", "mode": "action"}],
            {"_relay_collaboration_manifest": manifest},
        )
        SessionController(session_store).record_collaboration_round_started(
            session["id"], manifest
        )

        registry.reap_stale_runs()

        assert daemon_store.get_run_request(prepared["id"])["status"] == "running"
        assert len(registry.take_commands("sbx_alice", "node_token")) == 1


def test_reaper_expires_a_prepared_request_without_a_durable_round(
    monkeypatch,
) -> None:
    monkeypatch.setattr(
        "relay.daemon_registry.config.PREPARED_ADMISSION_LEASE_SECONDS", 0
    )
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        daemon_store.register_node(store_node_payload())
        registry = DaemonNodeRegistry(session_store, daemon_store)
        session = session_store.create_session(
            {"workspacePath": "/workspace", "taskGoal": "expire admission"}
        )
        prepared = daemon_store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": session["id"],
                "taskGoal": session["taskGoal"],
                "assignments": [],
                "state": {},
                "status": "prepared",
            }
        )

        registry.reap_stale_runs()

        expired = daemon_store.get_run_request(prepared["id"])
        assert expired["status"] == "failed"
        assert "expired" in expired["error"]


def test_cancelling_a_prepared_request_prevents_later_reaper_activation() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        backend = ServerDaemonNodeBackend(registry)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        session = session_store.create_session(
            {
                "workspacePath": "/workspace/alice",
                "ownerUserId": "alice",
                "taskGoal": "cancel admission",
            }
        )
        manifest = {"collaborationId": "col_1", "roundId": "round_1"}
        prepared = registry.prepare_run_request(
            "sbx_alice",
            session["id"],
            session["taskGoal"],
            [{"executorKind": "codex", "mode": "action"}],
            {"_relay_collaboration_manifest": manifest},
        )
        SessionController(session_store).record_collaboration_round_started(
            session["id"], manifest
        )

        stopped = backend.cancel_run("sbx_alice", session["id"], "stop")
        assert stopped and stopped["status"] == "cancelled"
        registry.reap_stale_runs()

        assert daemon_store.get_run_request(prepared["id"])["status"] == "cancelled"
        assert registry.take_commands("sbx_alice", "node_token") == []


def test_direct_activation_refuses_a_cancelled_prepared_request() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        session = session_store.create_session(
            {"workspacePath": "/workspace/alice", "taskGoal": "cancel admission"}
        )
        prepared = registry.prepare_run_request(
            "sbx_alice",
            session["id"],
            session["taskGoal"],
            [{"executorKind": "codex", "mode": "action"}],
            {},
        )
        daemon_store.update_run_request(prepared["id"], {"status": "cancelled"})

        with pytest.raises(ValueError, match="cannot activate.*cancelled"):
            registry.activate_run_request(prepared["id"])

        assert registry.take_commands("sbx_alice", "node_token") == []


def test_expired_admission_cannot_revive_after_a_newer_terminal_decision() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        daemon_store.register_node(store_node_payload())
        registry = DaemonNodeRegistry(session_store, daemon_store)
        session = session_store.create_session(
            {"workspacePath": "/workspace", "taskGoal": "do not revive"}
        )
        prepared = daemon_store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": session["id"],
                "taskGoal": session["taskGoal"],
                "assignments": [],
                "state": {"_relay_collaboration_admission_expired": True},
                "status": "failed",
                "error": (
                    "Collaboration admission expired before its authoritative "
                    "round event was committed."
                ),
            }
        )
        SessionController(session_store).cancel_session(session["id"], "stop")

        with pytest.raises(ValueError, match="terminal session"):
            registry.prepare_run_request(
                "sbx_alice",
                session["id"],
                session["taskGoal"],
                [],
                {},
                request_id=prepared["id"],
            )

        assert daemon_store.get_run_request(prepared["id"])["status"] == "failed"


def test_cancelled_expired_request_cannot_revive_even_before_session_cancel_event() -> (
    None
):
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        daemon_store.register_node(store_node_payload())
        registry = DaemonNodeRegistry(session_store, daemon_store)
        session = session_store.create_session(
            {"workspacePath": "/workspace", "taskGoal": "expire then cancel"}
        )
        SessionController(session_store).fail_session(
            session["id"], "Collaboration admission expired before the round started."
        )
        request = daemon_store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": session["id"],
                "taskGoal": session["taskGoal"],
                "assignments": [],
                "state": {
                    "_relay_collaboration_admission_expired": True,
                    "_relay_collaboration_new_session": True,
                },
                "status": "cancelled",
            }
        )

        with pytest.raises(ValueError, match="expired failure"):
            registry.prepare_run_request(
                "sbx_alice",
                session["id"],
                session["taskGoal"],
                [],
                {},
                request_id=request["id"],
            )

        assert daemon_store.get_run_request(request["id"])["status"] == "cancelled"


def test_reaper_never_dispatches_a_running_request_for_a_terminal_session() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        session = session_store.create_session(
            {"workspacePath": "/workspace/alice", "taskGoal": "stay cancelled"}
        )
        request = daemon_store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": session["id"],
                "taskGoal": session["taskGoal"],
                "assignments": [
                    {
                        "assignmentId": "assignment_terminal",
                        "executorKind": "codex",
                        "mode": "action",
                    }
                ],
                "state": {},
                "status": "running",
            }
        )
        SessionController(session_store).cancel_session(session["id"], "stop")

        registry.reap_stale_runs()

        assert daemon_store.get_run_request(request["id"])["status"] == "cancelled"
        assert registry.take_commands("sbx_alice", "node_token") == []


def test_stale_activation_cannot_publish_after_persistent_cancellation_fence() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        backend = ServerDaemonNodeBackend(registry)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        session = session_store.create_session(
            {"workspacePath": "/workspace/alice", "taskGoal": "cancel before queue"}
        )
        stale_running = daemon_store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": session["id"],
                "taskGoal": session["taskGoal"],
                "assignments": [
                    {
                        "assignmentId": "assignment_cancel_fence",
                        "executorKind": "codex",
                        "mode": "action",
                    }
                ],
                "state": {},
                "status": "running",
            }
        )

        stopped = backend.cancel_run("sbx_alice", session["id"], "stop")
        assert stopped and stopped["status"] == "cancelled"
        registry._enqueue_current_assignment(stale_running)

        assert daemon_store.get_run_request(stale_running["id"])["status"] == (
            "cancelled"
        )
        assert registry.take_commands("sbx_alice", "node_token") == []


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_command_claim_rejects_queued_work_after_session_terminalization(
    daemon_store_factory,
) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = daemon_store_factory(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "finish before daemon claim",
                    "assignments": [{"agent": "codex", "mode": "action"}],
                },
            )
            SessionController(session_store).complete_session(
                session["id"], "finished elsewhere"
            )

            assert registry.take_commands("sbx_alice", "node_token") == []

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_run_request_creation_bounds_durable_queue_atomically(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                **store_node_payload(),
                "maxConcurrentRuns": 2,
            }
        )

        # Capacity of delivered requests plus as many deferred behind a held workspace.
        for index in range(4):
            store.create_run_request(
                {
                    "nodeId": "sbx_alice",
                    "sessionId": f"ses_capacity_{index}",
                    "taskGoal": "answer independently",
                    "assignments": [{"agent": "codex"}],
                    "state": {},
                }
            )

        with pytest.raises(ValueError, match="capacity is exhausted"):
            store.create_run_request(
                {
                    "nodeId": "sbx_alice",
                    "sessionId": "ses_capacity_overflow",
                    "taskGoal": "one request too many",
                    "assignments": [{"agent": "codex"}],
                    "state": {},
                }
            )


def test_backend_run_does_not_block_the_asyncio_event_loop() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            backend = ServerDaemonNodeBackend(registry)
            request = {
                "taskGoal": "exercise admission",
                "assignments": [{"agent": "codex"}],
            }
            original = backend._normalize_run_request

            loop = asyncio.get_running_loop()
            responded = Event()

            def normalize_with_loop_check(sandbox_id, payload):
                # The callback must run while normalization is still in progress.
                loop.call_soon_threadsafe(responded.set)
                assert responded.wait(timeout=5), "Run admission blocked the event loop"
                return original(sandbox_id, payload)

            backend._normalize_run_request = normalize_with_loop_check
            with pytest.raises(KeyError):
                await backend.run("missing", request)
            assert responded.is_set()

    asyncio.run(run_flow())


def test_dispatch_scopes_do_not_serialize_unrelated_nodes() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        first_entered = Event()
        release_first = Event()

        def hold_first_node() -> None:
            with registry.dispatch_scope(["node_a"]):
                first_entered.set()
                release_first.wait(timeout=1)

        with ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(hold_first_node)
            assert first_entered.wait(timeout=1)
            with registry.dispatch_scope(["node_b"]):
                pass
            release_first.set()
            future.result(timeout=1)
        assert registry._dispatch_locks == {}


def test_cross_replica_node_hydration_precedes_node_scope(monkeypatch) -> None:
    with TemporaryDirectory() as root:
        database_url = f"sqlite:///{root}/daemon.db"
        first = DaemonNodeRegistry(
            make_session_store(root),
            DatabaseDaemonStore(database_url, create_schema=True),
        )
        second = DaemonNodeRegistry(
            make_session_store(root), DatabaseDaemonStore(database_url)
        )
        second.register(
            {
                "sandboxId": "sbx_remote",
                "userId": "remote",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            }
        )
        original_refresh = first._refresh_persisted_liveness

        def assert_no_node_lock(sandbox_id: str | None = None) -> None:
            assert first._dispatch_locks == {}
            original_refresh(sandbox_id)

        monkeypatch.setattr(first, "_refresh_persisted_liveness", assert_no_node_lock)

        assert first.take_commands("sbx_remote", "node_token") == []


def test_daemon_output_retry_after_registry_restart_is_deduplicated() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "implement auth",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            output = {
                "type": "run.output",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "stream": "stdout",
                "text": "progress\n",
                "sequence": 0,
            }
            registry.handle_event("sbx_alice", output, "node_token")

            restarted = DaemonNodeRegistry(session_store, make_daemon_store(root))
            restarted.handle_event("sbx_alice", output, "node_token")

            events = [
                event
                for event in session_store.get_session(session["id"])["events"]
                if event["type"] == "agent.output"
            ]
            assert len(events) == 1
            assert events[0]["sequence"] == 0
            assert events[0]["text"] == "progress\n"

    asyncio.run(run_flow())


@pytest.mark.parametrize("terminal_log", [True, False])
def test_daemon_cancel_event_clears_active_run_request(terminal_log: bool) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "stop this",
                    "assignments": [{"agent": "claude"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "claude",
                    "stream": "stdout",
                    "sequence": 0,
                    "text": "● Updated schema; migration verification remains.",
                },
                "node_token",
            )
            registry.cancel_active_run("sbx_alice", session["id"], "no longer needed")
            [cancel] = registry.take_commands("sbx_alice", "node_token")
            assert cancel["type"] == "run.cancel"
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.cancelled",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "claude",
                    "reason": "no longer needed",
                    **({"agentLog": "● Updated schema; migration verification remains."} if terminal_log else {}),
                },
                "node_token",
            )

            assert session_store.get_session(session["id"])["status"] == "cancelled"
            assert "migration verification remains" in session_store.get_session(session["id"])["agentRuns"][-1]["agentLog"]
            assert daemon_store.list_active_run_requests("sbx_alice") == []

    asyncio.run(run_flow())


def test_terminal_event_wins_over_stale_reaper_on_another_registry(monkeypatch) -> None:
    class PausingTerminalStore(DatabaseDaemonStore):
        def __init__(self, database_url: str):
            super().__init__(database_url, create_schema=True)
            self.terminal_marked = Event()
            self.release_terminal = Event()

        def mark_command_cancelled(
            self, node_id: str, event: dict[str, object]
        ) -> bool:
            accepted = super().mark_command_cancelled(node_id, event)
            self.terminal_marked.set()
            assert self.release_terminal.wait(timeout=1)
            return accepted

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            terminal_store = PausingTerminalStore(database_url)
            registry = DaemonNodeRegistry(session_store, terminal_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "cancel safely",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            [request] = terminal_store.list_active_run_requests("sbx_alice")
            terminal_store.update_run_request(
                request["id"], {"currentStartedAt": "2020-01-01T00:00:00.000Z"}
            )
            second = DaemonNodeRegistry(
                make_session_store(root), DatabaseDaemonStore(database_url)
            )
            monkeypatch.setattr(
                "relay.daemon_registry.config.DAEMON_RUN_TIMEOUT_MS", 1
            )
            event = {
                "type": "run.cancelled",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "reason": "user requested",
            }

            with ThreadPoolExecutor(max_workers=1) as executor:
                terminal_future = executor.submit(
                    registry.handle_event, "sbx_alice", event, "node_token"
                )
                assert terminal_store.terminal_marked.wait(timeout=1)
                second.reap_stale_runs()
                terminal_store.release_terminal.set()
                terminal_future.result(timeout=1)

            completed = session_store.get_session(session["id"])
            assert completed["status"] == "cancelled"
            assert (
                len(
                    [
                        item
                        for item in completed["events"]
                        if item["type"] == "agent.completed"
                    ]
                )
                == 1
            )

    asyncio.run(run_flow())


@pytest.mark.parametrize("terminal", ["cancelled", "completed", "failed"])
def test_reaper_recovers_ack_after_cancelled_session_without_rewriting_it(terminal):
    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root)
            task = tasks.create_task({"title": "Cancellation crash boundary"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            SessionController(sessions).cancel_session(command["sessionId"], "human cancelled")
            before_task = tasks.get_task(task["id"])
            before_session = sessions.get_session(command["sessionId"])
            event = {
                "type": f"run.{terminal}", "commandId": command["id"],
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": "codex", "exitCode": 0, "reason": "stopped", "error": "stopped",
            }
            assert getattr(registry.daemon_store, f"mark_command_{terminal}")("sbx_alice", event)
            registry.reap_stale_runs()
            assert registry.daemon_store.active_run_request_for_task(task["id"]) is None
            assert sessions.get_session(command["sessionId"]) == before_session
            assert tasks.get_task(task["id"]) == before_task
            registry.reap_stale_runs()
            assert sessions.get_session(command["sessionId"]) == before_session

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reaper_republishes_durable_stop_after_crash(store_factory):
    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Recover stop publication"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            request = registry.daemon_store.run_request_for_command(command["id"])
            stopping = registry.daemon_store.request_run_stop(request["id"], command["id"], "human cancelled")
            SessionController(sessions).cancel_session(command["sessionId"], "human cancelled")
            registry.reap_stale_runs()
            registry.reap_stale_runs()
            [cancel] = registry.daemon_store.take_queued_commands("sbx_alice")
            assert cancel["id"] == stopping["state"]["_relay_stop_command_id"]
            assert cancel["command"]["type"] == "run.cancel"
            assert registry.daemon_store.active_run_request_for_task(task["id"]) is not None

    asyncio.run(run_flow())


@pytest.mark.parametrize("reason", ["timeout", "retired"])
@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("ack", ["cancelled", "completed"])
def test_delivered_task_reservation_waits_for_exit_acknowledgement(reason, store_factory, ack):
    async def run_flow():
        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Stop before transfer"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            request = registry.daemon_store.run_request_for_command(command["id"])
            if reason == "timeout":
                registry.daemon_store.update_run_request(request["id"], {"currentStartedAt": "2000-01-01T00:00:00Z"})
            else:
                registry.fence_managed_node("sbx_alice")
            registry.reap_stale_runs()
            assert registry.daemon_store.active_run_request_for_task(task["id"])["id"] == request["id"]
            assert registry.daemon_store.get_command(command["id"])["status"] == "dispatched"
            registry.daemon_store.renew_command_leases("sbx_alice", [(command["id"], command["leaseId"])], lease_seconds=-1)
            commands = registry.daemon_store.take_queued_commands("sbx_alice")
            assert [item["command"]["type"] for item in commands] == ["run.cancel"]
            registry.handle_event("sbx_alice", {
                "type": f"run.{ack}", "commandId": command["id"], "exitCode": 0,
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": "codex", "reason": "process exited", "leaseId": command["leaseId"],
            }, "node_token")
            assert registry.daemon_store.active_run_request_for_task(task["id"]) is None
            assert _sessions.get_session(command["sessionId"])["status"] == "cancelled"

    asyncio.run(run_flow())


def test_terminal_event_retry_recovers_after_handler_crash() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "recover terminal",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            event = {
                "type": "run.cancelled",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "reason": "user requested",
            }
            assert daemon_store.mark_command_cancelled("sbx_alice", event)

            restarted = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            restarted.handle_event("sbx_alice", event, "node_token")

            recovered = session_store.get_session(session["id"])
            assert recovered["status"] == "cancelled"
            assert daemon_store.list_active_run_requests("sbx_alice") == []

    asyncio.run(run_flow())


def test_terminal_event_retry_fails_orphaned_run_when_session_was_deleted() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "finish after deletion",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            event = {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 1,
                "agentLog": "agent failed",
            }
            assert daemon_store.mark_command_completed("sbx_alice", event)
            claimed = daemon_store.claim_terminal_run_request(
                command["id"], event, "claim_crashed", 60
            )
            assert claimed and claimed["status"] == "finalizing"
            claimed = daemon_store.update_run_request(
                claimed["id"],
                {
                    "state": {
                        **claimed["state"],
                        "_relay_terminal_claim_expires_at": "2020-01-01T00:00:00.000Z",
                    }
                },
            )
            session_store.delete_session(session["id"])

            registry.reap_stale_runs()

            assert daemon_store.list_active_run_requests("sbx_alice") == []
            recovered = daemon_store.get_run_request(claimed["id"])
            assert recovered and recovered["status"] == "failed"
            assert recovered["error"] == (
                f"Session {session['id']} disappeared before run finalization."
            )

    asyncio.run(run_flow())


def test_terminal_event_replay_is_claimed_by_only_one_backend_replica() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            database_url = f"sqlite:///{root}/daemon.db"
            session_store = make_session_store(root)
            daemon_store = DatabaseDaemonStore(database_url, create_schema=True)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "finalize once",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            event = {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 0,
                "agentLog": "done",
            }
            assert daemon_store.mark_command_completed("sbx_alice", event)
            replicas = [
                DaemonNodeRegistry(
                    make_session_store(root), DatabaseDaemonStore(database_url)
                )
                for _ in range(2)
            ]

            with ThreadPoolExecutor(max_workers=2) as executor:
                list(
                    executor.map(
                        lambda replica: replica.handle_event(
                            "sbx_alice", event, "node_token"
                        ),
                        replicas,
                    )
                )

            completed = session_store.get_session(session["id"])
            assert completed["status"] == "completed"
            assert (
                len(
                    [
                        item
                        for item in completed["events"]
                        if item["type"] == "agent.completed"
                    ]
                )
                == 1
            )

    asyncio.run(run_flow())


def test_daemon_run_timeout_waits_for_stop_acknowledgement(monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "hang",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "still working",
                    "sequence": 0,
                },
                "node_token",
            )
            [request] = daemon_store.list_active_run_requests("sbx_alice")
            # Backdate the progress report too: output only defers the deadline
            # while it keeps arriving, and this run has gone quiet since.
            daemon_store.update_run_request(
                request["id"],
                {
                    "currentStartedAt": "2020-01-01T00:00:00.000Z",
                    "currentProgressAt": "2020-01-01T00:00:00.000Z",
                },
            )

            monkeypatch.setattr(
                "relay.daemon_registry.config.DAEMON_RUN_TIMEOUT_MS", 1
            )
            registry.reap_stale_runs()

            assert session_store.get_session(session["id"])["status"] == "running"
            [cancel] = registry.take_commands("sbx_alice", "node_token")
            assert cancel["type"] == "run.cancel"
            registry.handle_event("sbx_alice", {
                "type": "run.cancelled", "commandId": command["id"],
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": "codex", "reason": cancel["reason"], "leaseId": command["leaseId"],
            }, "node_token")
            failed = session_store.get_session(session["id"])
            assert failed["status"] == "cancelled"
            assert "timed out" in cancel["reason"]
            assert daemon_store.list_active_run_requests("sbx_alice") == []

    monkeypatch.setattr("relay.daemon_registry.config.DAEMON_RUN_TIMEOUT_MS", 60_000)
    asyncio.run(run_flow())


def _pipeline_registry(
    root: str, *, work_results: bool = False, agents: tuple[str, ...] = ("codex", "claude"),
) -> tuple[Any, Any, Any]:
    session_store = make_session_store(root)
    daemon_store = make_daemon_store(root)
    registry = DaemonNodeRegistry(
        session_store, daemon_store, task_store=make_task_store(root)
    )
    registry.register(
        {
            "sandboxId": "sbx_alice",
            "userId": "alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": list(agents),
            "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "round-result", *(["work-results"] if work_results else [])],
            "status": "ready",
        },
        "ui_token",
    )
    return session_store, daemon_store, registry


@pytest.mark.parametrize("task_bound", [False, True])
@pytest.mark.parametrize("report, expected, task_status", [
    ({"status": "done", "work": {"status": "done", "evidence": ["Reproduction and regression checks passed"]}}, "reported_done", "done"),
    ({"status": "done"}, "unverified", "done"),
    ({"status": "done", "work": {"status": "done"}}, "unverified", "done"),
    (None, "unverified", "done"),
    ({"status": "continue"}, "unfinished", "assigned"),
    ({"status": "continue", "work": {"status": "continue", "note": "Implementation remains", "evidence": []}}, "unfinished", "assigned"),
    ({"status": "blocked", "work": {"status": "blocked", "note": "Need a fixture", "evidence": []}}, "blocked", "waiting_for_human"),
])
def test_single_agent_work_outcome_is_independent_of_execution(task_bound, report, expected, task_status):
    async def flow():
        with TemporaryDirectory() as root:
            sessions, daemon, registry = _pipeline_registry(root, work_results=True)
            task = registry.task_store.create_task({"title": "Resolve the failure", "acceptancePolicy": "automatic"}) if task_bound else None
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Resolve the failure", "assignments": [{"agent": "codex"}],
                **({"taskId": task["id"]} if task else {}),
            })
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert command["state"].get("work_result_required") is True
            _start_run(registry, command)
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": command["id"], "sessionId": session["id"],
                "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
                **({"roundResult": report} if report else {}),
            }, "node_token")
            assert registry.take_commands("sbx_alice", "node_token") == []
            finished = sessions.get_session(session["id"])
            assert finished["status"] == "completed"
            assert finished["workOutcome"] == expected
            assert next(e for e in reversed(finished["events"]) if e["type"] == "session.completed")["workOutcome"] == expected
            if task:
                updated = registry.task_store.get_task(task["id"])
                assert updated["status"] == task_status
                if expected == "unfinished":
                    assert updated["continuationSessionId"] == session["id"]
    asyncio.run(flow())


@pytest.mark.parametrize("agent", AGENT_NAMES)
@pytest.mark.parametrize("streamed", [False, True])
def test_standalone_thread_answer_does_not_dispatch_a_second_turn(agent, streamed):
    answer = "我是 Newton。"
    message = {"role": "assistant", "content": [{"type": "text", "text": answer}]}
    frame = {
        "pi": {"type": "message_end", "message": message},
        "claude": {"type": "assistant", "message": message},
        "codex": {"type": "item.completed", "item": {"type": "agent_message", "text": answer}},
        "opencode": {"type": "text", "part": {"text": answer}},
        "antigravity": {"type": "text", "delta": True, "part": {"text": answer}},
        "grok": {"type": "text", "delta": True, "part": {"text": answer}},
    }[agent]
    with TemporaryDirectory() as root:
        sessions, _, registry = _pipeline_registry(root, work_results=True, agents=(agent,))
        session = asyncio.run(ServerDaemonNodeBackend(registry).run("sbx_alice", {
            "taskGoal": "你是谁？", "assignments": [{"agent": agent}],
        }))
        [command] = registry.take_commands("sbx_alice", "node_token")
        _start_run(registry, command)
        transcript = json.dumps(frame) + "\n"
        if streamed:
            registry.handle_event("sbx_alice", {
                "type": "run.output", "commandId": command["id"], "sessionId": session["id"],
                "runId": command["runId"], "agent": agent, "stream": "stdout",
                "text": transcript, "sequence": 0,
            }, "node_token")
        _complete_round_turn(registry, command, agent=agent, agentLog="" if streamed else transcript)
        assert registry.take_commands("sbx_alice", "node_token") == []
        finished = sessions.get_session(session["id"])
        assert finished["status"] == "completed"
        assert len(finished["agentRuns"]) == 1
        assert finished["workOutcome"] == "unverified"


def test_optional_suggestions_and_done_do_not_replay_a_task():
    async def flow():
        with TemporaryDirectory() as root:
            sessions, _, registry = _pipeline_registry(root, work_results=True)
            task = registry.task_store.create_task({"title": "Finish the work", "acceptancePolicy": "automatic"})
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Finish the work", "taskId": task["id"], "assignments": [{"agent": "codex"}],
            })
            [command] = registry.take_commands("sbx_alice", "node_token")
            _start_run(registry, command)
            _complete_round_turn(registry, command, roundResult={"status": "done"}, nextSteps=["Add benchmarks"])
            assert registry.task_store.get_task(task["id"])["status"] == "done"
            closed = sessions.get_session(session["id"])
            assert closed["workOutcome"] == "unverified"
            assert closed["nextSteps"] == ["Add benchmarks"]
            assert registry.take_commands("sbx_alice", "node_token") == []

    asyncio.run(flow())


@pytest.mark.parametrize("work_results, acceptance, expected", [
    (False, "automatic", "unverified"),
    (True, "human", "needs_review"),
])
def test_work_outcome_preserves_legacy_and_human_acceptance(work_results, acceptance, expected):
    async def flow():
        with TemporaryDirectory() as root:
            sessions, _, registry = _pipeline_registry(root, work_results=work_results)
            task = registry.task_store.create_task({"title": "Deliver", "acceptancePolicy": acceptance})
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Deliver", "taskId": task["id"], "assignments": [{"agent": "codex"}],
            })
            [command] = registry.take_commands("sbx_alice", "node_token")
            _start_run(registry, command)
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": command["id"], "sessionId": session["id"],
                "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
                "roundResult": {"status": "done", "work": {"status": "done", "evidence": ["Checks passed"]}},
            }, "node_token")
            assert sessions.get_session(session["id"])["workOutcome"] == expected
            assert registry.task_store.get_task(task["id"])["status"] == ("review" if acceptance == "human" else "done")
    asyncio.run(flow())


@pytest.mark.parametrize("mode, required", [("action", True), ("ask", False), ("review", False)])
def test_single_agent_protocol_is_frozen_across_capability_changes(mode, required):
    with TemporaryDirectory() as root:
        sessions, _, registry = _pipeline_registry(root, work_results=True)
        session = sessions.create_session({"workspacePath": "/workspace/alice", "taskGoal": "Resolve"})
        assignments = [{"executorKind": "codex", "mode": mode}]
        request = registry.prepare_run_request("sbx_alice", session["id"], "Resolve", assignments, {})
        assert request["state"]["_relay_work_protocol"] is required
        registry.register({
            "sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
            "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"], "status": "ready",
            "capabilities": ["workspace-scope", "thread-workspaces", "task-workspaces", "round-result"],
        }, "ui_token")
        replay = registry.prepare_run_request(
            "sbx_alice", session["id"], "Resolve", assignments, {}, request_id=request["id"],
        )
        assert replay["state"]["_relay_work_protocol"] is required
        registry.activate_run_request(request["id"])
        if required:
            assert registry.daemon_store.get_run_request(request["id"])["status"] == "failed"
            assert "work-results" in sessions.get_session(session["id"])["finalOutcome"]
            assert registry.take_commands("sbx_alice", "node_token") == []
        else:
            [command] = registry.take_commands("sbx_alice", "node_token")
            assert not command["state"].get("work_result_required")


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_team_work_contract_survives_backend_restart(daemon_store_factory):
    async def flow():
        with TemporaryDirectory() as root:
            sessions = make_session_store(root)
            daemon = daemon_store_factory(root)
            registry = DaemonNodeRegistry(sessions, daemon)
            registry.register({
                "sandboxId": "sbx_alice", "userId": "alice",
                "token": "node_token", "workspacePath": "/workspace/alice",
                "protocolVersion": 1, "supportedAgents": ["codex", "claude"],
                "capabilities": ["workspace-scope", "thread-workspaces", "round-result", "work-results"],
                "status": "ready",
            }, "ui_token")
            recovered = DaemonNodeRegistry(sessions, daemon)
            # Polling revives the computer before its next full registration.
            assert recovered.take_commands("sbx_alice", "node_token") == []
            assert recovered.is_live("sbx_alice")
            from relay.teams.dispatch import team_member_assignments

            assignments = team_member_assignments(
                [{"id": "lead", "executorKind": "codex"},
                 {"id": "builder", "executorKind": "claude"}],
                team={"id": "team", "leadAgentId": "lead"},
            )
            for assignment in assignments:
                assignment.pop("agentId", None)  # Logical authorization is covered by API tests.
            session = await ServerDaemonNodeBackend(recovered).run("sbx_alice", {
                "taskGoal": "Deliver with required evidence", "assignments": assignments,
            })
            assert session["status"] == "running"
            assert recovered.take_commands("sbx_alice", "node_token")
    asyncio.run(flow())


@pytest.mark.parametrize("daemon_store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_capability_changes_reach_other_backend_replicas(daemon_store_factory):
    with TemporaryDirectory() as root:
        sessions = make_session_store(root)
        daemon = daemon_store_factory(root)
        first = DaemonNodeRegistry(sessions, daemon)
        second = DaemonNodeRegistry(sessions, daemon)
        payload = {
            "sandboxId": "sbx_alice", "userId": "alice",
            "token": "node_token", "workspacePath": "/workspace/alice",
            "protocolVersion": 1, "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", "thread-workspaces", "work-results"], "status": "ready",
        }
        first.register(payload, "ui_token")
        assert "work-results" in second.get("sbx_alice")["capabilities"]
        # An older daemon replacing this process must revoke cached support too.
        first.register({**payload, "capabilities": []}, "ui_token")
        second.list_ready()
        assert not second.get("sbx_alice").get("capabilities")


@pytest.mark.parametrize("failure_type", ["run.completed", "run.failed"])
@pytest.mark.parametrize("verification_status", ["done", "blocked"])
def test_coordinator_repair_revalidates_all_work_before_task_acceptance(failure_type, verification_status):
    async def flow():
        with TemporaryDirectory() as root:
            sessions, daemon, registry = _pipeline_registry(root, work_results=True)
            task = registry.task_store.create_task({"title": "Repair and revalidate", "acceptancePolicy": "automatic"})
            assignments = [
                {"assignmentId": "lead", "agent": "codex", "coordinator": True},
                {"assignmentId": "build", "agent": "codex", "workKind": "implementation"},
                {"assignmentId": "verify", "agent": "claude", "mode": "review", "workKind": "verification"},
                {"assignmentId": "review", "agent": "claude", "mode": "review", "workKind": "review"},
                {"assignmentId": "final", "agent": "codex", "synthesizer": True},
            ]
            for item in assignments:
                item.update(required=True, teamSnapshot={"teamId": "team"})
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Repair and revalidate", "taskId": task["id"], "assignments": assignments,
            })

            def take(expected):
                [command] = registry.take_commands("sbx_alice", "node_token")
                assert command["assignmentId"] == expected
                return command

            def finish(command, *, failure=False, status="done"):
                _start_run(registry, command)
                event = {
                    "type": failure_type if failure else "run.completed",
                    "commandId": command["id"], "sessionId": session["id"],
                    "runId": command["runId"], "agent": command["agent"], "exitCode": 1 if failure else 0,
                }
                if failure and failure_type == "run.failed":
                    event["error"] = "Reviewer runtime failed"
                elif not failure:
                    event["roundResult"] = {"status": "done", "work": {"status": status, "evidence": ["Current attempt checks"]}}
                registry.handle_event("sbx_alice", event, "node_token")

            for expected in ("lead", "build", "verify"):
                finish(take(expected))
            finish(take("review"), failure=True)
            repair = take("lead")
            assert repair["state"]["repair_note"]
            request = daemon.active_run_request_for_session_any_node(session["id"])
            assert not request["state"].get("_relay_work_results")
            finish(repair)
            finish(take("build"))
            finish(take("verify"), status=verification_status)
            if verification_status == "done":
                finish(take("review"))
                finish(take("final"))
            assert registry.take_commands("sbx_alice", "node_token") == []
            assert registry.task_store.get_task(task["id"])["status"] == (
                "done" if verification_status == "done" else "waiting_for_human"
            )
            runs = sessions.get_session(session["id"])["agentRuns"]
            assert sum(run["assignmentId"] == "verify" for run in runs) == 2
    asyncio.run(flow())


def test_required_review_failure_cannot_be_closed_by_later_success() -> None:
    async def flow():
        with TemporaryDirectory() as root:
            sessions, _, registry = _pipeline_registry(root)
            task = registry.task_store.create_task({"title": "Required review"})
            await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Review and synthesize", "taskId": task["id"],
                "assignments": [
                    {"agent": "claude", "mode": "review", "required": True},
                    {"agent": "codex", "mode": "review", "synthesizer": True},
                ],
            })
            [review] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, review, 1)
            [final] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": final["id"], "sessionId": final["sessionId"],
                "runId": final["runId"], "agent": final["agent"], "exitCode": 0,
                "roundResult": {"status": "done"},
            }, "node_token")
            assert registry.task_store.get_task(task["id"])["status"] == "waiting_for_human"
    asyncio.run(flow())


@pytest.mark.parametrize("configured", [False, True])
def test_team_work_contract_refuses_a_daemon_without_evidence_support(configured):
    async def flow():
        with TemporaryDirectory() as root:
            _, _, registry = _pipeline_registry(root)
            from relay.teams.dispatch import team_member_assignments

            assignments = team_member_assignments(
                [{"id": "lead", "executorKind": "codex"}, {"id": "builder", "executorKind": "claude"}],
                team={"id": "team", "leadAgentId": "lead", **({"acceptanceCriteria": ["Tests pass"]} if configured else {})},
            )
            with pytest.raises(ValueError, match="work-results"):
                await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                    "taskGoal": "Deliver with required evidence",
                    "assignments": assignments,
                })
    asyncio.run(flow())


@pytest.mark.parametrize("consultation", [False, True])
def test_team_work_evidence_repairs_owner_and_revalidates_before_completion(consultation) -> None:
    async def flow():
        with TemporaryDirectory() as root:
            sessions, _, registry = _pipeline_registry(root, work_results=True)
            snapshot = {"teamId": "team", "leadAgentId": "lead", "memberAgentIds": ["lead", "builder", "reviewer"]}
            task = registry.task_store.create_task({"title": "Deliver with review", "acceptancePolicy": "automatic"})
            assignments = [
                {"assignmentId": "lead", "agentId": "lead", "agent": "codex", "coordinator": True, "workKind": "coordination"},
                {"assignmentId": "build", "agentId": "builder", "agent": "codex", "role": "implementer", "workKind": "implementation"},
                {"assignmentId": "review", "agentId": "reviewer", "agent": "claude", "role": "reviewer", "mode": "review", "workKind": "review"},
                {"assignmentId": "final", "agentId": "lead", "agent": "codex", "synthesizer": True, "workKind": "synthesis"},
            ]
            for item in assignments:
                item.pop("agentId")  # Execution-plane fixture; logical authorization is covered by API tests.
                item.update(teamSnapshot=snapshot, required=True)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Deliver", "taskId": task["id"], "assignments": assignments,
            })

            def finish(command, work):
                _start_run(registry, command)
                registry.handle_event("sbx_alice", {
                    "type": "run.completed", "commandId": command["id"], "sessionId": command["sessionId"],
                    "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
                    "roundResult": {"status": "done", "work": work},
                }, "node_token")

            good = {"status": "done", "evidence": ["Acceptance checks passed"]}
            for expected in ("lead", "build"):
                [command] = registry.take_commands("sbx_alice", "node_token")
                assert command["assignmentId"] == expected
                assert command["state"]["work_result_required"] is True
                finish(command, good)
            [review] = registry.take_commands("sbx_alice", "node_token")
            finish(review, {"status": "blocked", "messages": [{"kind": "question", "toWorkItemId": "build", "text": "What is the empty input contract?"}]} if consultation else
                   {"status": "continue", "evidence": ["Empty input crashes"], "findings": [{"workItemId": "build", "note": "Handle empty input"}]})
            for expected in ("build", "review", "final"):
                [command] = registry.take_commands("sbx_alice", "node_token")
                assert command["assignmentId"] == expected
                if not consultation and expected == "review":
                    assert "repair_note" not in command["state"]
                    assert "revalidate" in command["state"]["work_revalidation_note"]
                if consultation and expected == "build":
                    assert "What is the empty input contract?" in command["state"]["work_question"]
                    finish(command, {**good, "messages": [{"kind": "answer", "toWorkItemId": "review", "text": "Empty input returns 400"}]})
                else:
                    if consultation and expected == "review":
                        assert command["state"]["work_messages"][0]["kind"] == "answer"
                    finish(command, good)
            assert registry.task_store.get_task(task["id"])["status"] == "done"
            if consultation:
                assert sessions.get_session(session["id"])["agentRuns"][3]["consultation"] is True
            assert len(sessions.get_session(session["id"])["agentRuns"]) == 6
            assert sessions.get_session(session["id"])["agentRuns"][-1]["workResult"]["evidence"] == good["evidence"]
    asyncio.run(flow())


@pytest.mark.parametrize("exhaust_budget", [False, True])
def test_build_review_repairs_findings_and_bounds_review_cycles(exhaust_budget) -> None:
    async def flow():
        with TemporaryDirectory() as root:
            sessions, _, registry = _pipeline_registry(root, work_results=True)
            snapshot = {
                "teamId": "team", "leadAgentId": "lead",
                "memberAgentIds": ["lead", "builder", "reviewer", "unused"],
                "collaborationStyle": "build_review", "workContractVersion": 1,
            }
            assignments = [
                {"assignmentId": "build", "agent": "codex", "role": "implementer",
                 "mode": "action", "workKind": "implementation"},
                {"assignmentId": "review", "agent": "claude", "role": "reviewer",
                 "mode": "review", "synthesizer": True, "workKind": "synthesis"},
            ]
            for assignment in assignments:
                assignment.update(teamSnapshot=snapshot, required=True)
            task = registry.task_store.create_task({
                "title": "Fix empty input", "acceptancePolicy": "automatic",
            })
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Fix empty input", "taskId": task["id"],
                "assignments": assignments,
            })

            def take(expected):
                [command] = registry.take_commands("sbx_alice", "node_token")
                assert command["assignmentId"] == expected
                assert not command["state"].get("team_plan_candidates")
                return command

            def finish(command, work):
                _start_run(registry, command)
                registry.handle_event("sbx_alice", {
                    "type": "run.completed", "commandId": command["id"],
                    "sessionId": session["id"], "runId": command["runId"],
                    "agent": command["agent"], "exitCode": 0,
                    "roundResult": {"status": work["status"], "work": work},
                }, "node_token")

            good = {"status": "done", "evidence": ["Acceptance checks passed"]}
            findings = {
                "status": "continue", "evidence": ["Empty input crashes"],
                "findings": [{"workItemId": "build", "note": "Handle empty input"}],
            }
            cycles = 3 if exhaust_budget else 2
            for cycle in range(cycles):
                build = take("build")
                if cycle:
                    assert "Handle empty input" in build["state"]["repair_note"]
                finish(build, good)
                review = take("review")
                if cycle:
                    assert "revalidate" in review["state"]["work_revalidation_note"]
                finish(review, findings if exhaust_budget or cycle == 0 else good)

            assert registry.take_commands("sbx_alice", "node_token") == []
            assert registry.task_store.get_task(task["id"])["status"] == (
                "waiting_for_human" if exhaust_budget else "done"
            )
            completed = sessions.get_session(session["id"])
            assert len(completed["agentRuns"]) == cycles * 2
            assert completed["workOutcome"] == ("blocked" if exhaust_budget else "reported_done")

    asyncio.run(flow())


def _start_run(registry: Any, command: dict[str, Any]) -> None:
    if command.get("reportExecutionStarted"):
        registry.handle_event(
            "sbx_alice",
            {
                "type": "run.executing",
                "commandId": command["id"],
                **({"leaseId": command["leaseId"]} if command.get("leaseId") else {}),
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": command["agent"],
            },
            "node_token",
        )


def _finish_run(registry: Any, command: dict[str, Any], exit_code: int) -> None:
    _start_run(registry, command)
    registry.handle_event(
        "sbx_alice",
        {
            "type": "run.completed",
            "commandId": command["id"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": command["agent"],
            "exitCode": exit_code,
            "agentLog": f"{command['agent']} exit {exit_code}",
        },
        "node_token",
    )


def test_lead_repairs_a_failed_teammate_and_the_pipeline_resumes() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Ship it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "ship it",
                    "assignments": [
                        {
                            "agent": "codex",
                            "coordinator": True,
                        },
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )

            [lead] = registry.take_commands("sbx_alice", "node_token")
            assert lead["agent"] == "codex"
            _finish_run(registry, lead, 0)
            [member] = registry.take_commands("sbx_alice", "node_token")
            assert member["agent"] == "claude"
            _finish_run(registry, member, 3)

            # The member failed, so the lead gets the turn back instead of the
            # whole run dying with the earlier members' work already committed.
            [repair] = registry.take_commands("sbx_alice", "node_token")
            assert repair["agent"] == "codex"
            assert "exit code 3" in repair["state"]["repair_note"]
            assert "Do not repeat its work yourself" in repair["state"]["repair_note"]
            assert session_store.get_session(session["id"])["status"] == "running"

            _finish_run(registry, repair, 0)

            # Repaired: the pipeline resumes at the member that failed.
            [retry] = registry.take_commands("sbx_alice", "node_token")
            assert retry["agent"] == "claude"
            assert "repair_note" not in retry["state"]
            _finish_run(registry, retry, 0)
            assert registry.take_commands("sbx_alice", "node_token") == []
            assert session_store.get_session(session["id"])["status"] == "completed"

    asyncio.run(run_flow())


def test_repair_budget_is_spent_once_and_then_the_run_fails() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Ship it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "ship it",
                    "assignments": [
                        {
                            "agent": "codex",
                            "coordinator": True,
                        },
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )
            [lead] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, lead, 0)
            [member] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, member, 3)
            [repair] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, repair, 0)
            [retry] = registry.take_commands("sbx_alice", "node_token")

            # The repair did not hold: with the budget spent, the second
            # failure is terminal rather than looping the lead forever.
            _finish_run(registry, retry, 3)

            assert registry.take_commands("sbx_alice", "node_token") == []
            failed = session_store.get_session(session["id"])
            assert failed["status"] == "failed"
            assert "exit code 3" in failed["finalOutcome"]

    asyncio.run(run_flow())


def test_a_failing_lead_is_not_sent_back_to_repair_itself() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Ship it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "ship it",
                    "assignments": [
                        {"agent": "codex"},
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )
            [lead] = registry.take_commands("sbx_alice", "node_token")

            _finish_run(registry, lead, 1)

            assert registry.take_commands("sbx_alice", "node_token") == []
            assert session_store.get_session(session["id"])["status"] == "failed"

    asyncio.run(run_flow())


def test_a_task_less_room_does_not_send_the_lead_back_to_repair() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "what do you two think?",
                    "assignments": [
                        {"agent": "codex"},
                        {"agent": "claude"},
                    ],
                },
            )
            [lead] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, lead, 0)
            [member] = registry.take_commands("sbx_alice", "node_token")

            _finish_run(registry, member, 3)

            # No task, so there is nothing for a lead to "fix on this task".
            assert registry.take_commands("sbx_alice", "node_token") == []
            assert session_store.get_session(session["id"])["status"] == "failed"

    asyncio.run(run_flow())


def test_a_non_team_pipeline_does_not_invent_a_lead_for_repair() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Ship it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "ship it",
                    "assignments": [
                        {"agent": "codex"},
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )

            [first] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, first, 0)
            [second] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, second, 3)

            assert registry.take_commands("sbx_alice", "node_token") == []
            assert session_store.get_session(session["id"])["status"] == "failed"

    asyncio.run(run_flow())


def test_an_adaptive_team_uses_bounded_coordinator_repair() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Discuss it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "discuss it",
                    "assignments": [
                        {
                            "agent": "codex",
                            "coordinator": True,
                        },
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )

            [lead] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, lead, 0)
            [member] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, member, 3)

            [repair] = registry.take_commands("sbx_alice", "node_token")
            assert repair["agent"] == "codex"
            assert repair["state"]["repair_note"]
            assert "mode" not in repair
            assert session_store.get_session(session["id"])["status"] == "running"

    asyncio.run(run_flow())


def test_an_adaptive_round_stops_when_its_coordinator_fails() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Discuss it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "discuss it",
                    "assignments": [
                        {"agent": "codex", "coordinator": True},
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )

            [lead] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, lead, 3)

            assert registry.take_commands("sbx_alice", "node_token") == []
            assert session_store.get_session(session["id"])["status"] == "failed"

    asyncio.run(run_flow())


def test_an_adaptive_round_does_not_run_later_members_after_terminal_failure() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Review it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "review it",
                    "assignments": [
                        {"agent": "codex"},
                        {"agent": "claude"},
                    ],
                    "taskId": task["id"],
                },
            )

            [first] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, first, 3)
            assert registry.take_commands("sbx_alice", "node_token") == []
            assert session_store.get_session(session["id"])["status"] == "failed"
            assert registry.task_store.get_task(task["id"])["status"] == "blocked"

    asyncio.run(run_flow())


def test_discussion_round_keeps_collecting_after_a_participant_failure() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "compare the options",
                    "assignments": [
                        {"agent": "codex", "mode": "ask"},
                        {"agent": "claude", "mode": "ask"},
                    ],
                },
            )

            [first] = registry.take_commands("sbx_alice", "node_token")
            _finish_run(registry, first, 3)

            [second] = registry.take_commands("sbx_alice", "node_token")
            assert second["agent"] == "claude"
            _finish_run(registry, second, 0)

            completed = session_store.get_session(session["id"])
            assert completed["status"] == "completed"
            assert "1 participant assignment(s) failed" in completed["finalOutcome"]

    asyncio.run(run_flow())


def test_discussion_round_keeps_collecting_after_a_run_failed_event() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "compare the options",
                    "assignments": [
                        {"agent": "codex", "mode": "ask"},
                        {"agent": "claude", "mode": "ask"},
                    ],
                },
            )

            [first] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.failed",
                    "commandId": first["id"],
                    "sessionId": first["sessionId"],
                    "runId": first["runId"],
                    "agent": first["agent"],
                    "error": "daemon lost agent output",
                    "exitCode": 1,
                },
                "node_token",
            )

            [second] = registry.take_commands("sbx_alice", "node_token")
            assert second["agent"] == "claude"
            _finish_run(registry, second, 0)

            completed = session_store.get_session(session["id"])
            assert completed["status"] == "completed"
            assert "1 participant assignment(s) failed" in completed["finalOutcome"]

    asyncio.run(run_flow())


def test_a_failed_final_agent_cannot_publish_a_success_verdict() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Review it"})
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "review it",
                    "assignments": [{"agent": "codex"}],
                    "taskId": task["id"],
                },
            )

            [reviewer] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": reviewer["id"],
                    "sessionId": reviewer["sessionId"],
                    "runId": reviewer["runId"],
                    "agent": reviewer["agent"],
                    "exitCode": 3,
                    "agentLog": "review failed",
                    "roundResult": {"status": "done", "note": "do not trust"},
                },
                "node_token",
            )

            completed = session_store.get_session(session["id"])
            assert completed["status"] == "failed"
            assert completed["finalOutcome"] == "codex failed with exit code 3."
            assert registry.task_store.get_task(task["id"])["status"] == "blocked"

    asyncio.run(run_flow())


def test_only_the_final_assignment_reports_the_round_result() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, _daemon_store, registry = _pipeline_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = registry.task_store.create_task({"title": "Ship it"})
            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "ship it",
                    "assignments": [
                        {
                            "agent": "codex",
                            "coordinator": True,
                            "brief": "Implement the change.",
                        },
                        {
                            "agent": "claude",
                            "brief": "Review and synthesize the round.",
                        },
                    ],
                    "taskId": task["id"],
                },
            )

            [first] = registry.take_commands("sbx_alice", "node_token")
            assert first["assignmentId"]
            assert first["state"]["assignment_brief"] == "Implement the change."
            assert "assignment_id" not in first["state"]  # Legacy daemons used this to request a JSON checkpoint.
            assert "round_result_file" not in first["state"]
            assert sessions.get_session(first["sessionId"])["agentRuns"] == []
            _start_run(registry, first)
            [first_run] = sessions.get_session(first["sessionId"])["agentRuns"]
            assert first_run["assignmentId"] == first["assignmentId"]
            assert first_run["brief"] == "Implement the change."
            _finish_run(registry, first, 0)

            [final] = registry.take_commands("sbx_alice", "node_token")
            assert final["state"]["assignment_brief"] == (
                "Review and synthesize the round."
            )
            assert final["state"]["round_result_file"] == (".relay/round-result.json")

    asyncio.run(run_flow())


def _round_result_registry(
    root: str, store_factory=make_daemon_store, *, max_concurrent_runs: int = 1,
) -> tuple[Any, Any, Any]:
    session_store = make_session_store(root)
    daemon_store = store_factory(root)
    task_store = make_task_store(root)
    registry = DaemonNodeRegistry(session_store, daemon_store, task_store=task_store)
    registry.register(
        {
            "sandboxId": "sbx_alice",
            "userId": "alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "maxConcurrentRuns": max_concurrent_runs,
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "round-result"],
            "status": "ready",
        },
        "ui_token",
    )
    return session_store, task_store, registry


async def _run_task_round(registry: Any, backend: Any, task_id: str) -> dict[str, Any]:
    await backend.run(
        "sbx_alice",
        {
            "taskGoal": "migrate the billing tables",
            "assignments": [{"agent": "codex"}],
            "taskId": task_id,
        },
    )
    [command] = registry.take_commands("sbx_alice", "node_token")
    return command


def _complete_round_turn(registry: Any, command: dict[str, Any], **extra: Any) -> None:
    registry.handle_event(
        "sbx_alice",
        {
            "type": "run.completed",
            "commandId": command["id"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": "codex",
            "exitCode": 0,
            "agentLog": "migrated",
            **extra,
        },
        "node_token",
    )


def test_task_admission_versions_owner_and_fences_stale_finalization() -> None:
    async def run_flow() -> None:
        from relay.persistence.events import relay_task_event

        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root)
            task_id = tasks.create_task({"title": "Versioned execution"})["id"]
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task_id)
            request = registry.daemon_store.run_request_for_command(command["id"])
            owner = tasks.get_task(task_id)["executionOwner"]
            assert owner == {"requestId": request["id"], "revision": 1}
            assert request["state"]["_relay_task_execution_revision"] == 1

            # A replacement can already have finished when an old finalizer resumes.
            tasks.append_event(task_id, relay_task_event("task.execution.claimed", task_id, {
                "requestId": "replacement", "expectedRevision": 1,
            }))
            finished = tasks.append_event(task_id, relay_task_event("task.status", task_id, {
                "status": "done",
            }))
            registry._record_round_result(request, {"status": "continue", "note": "old"}, "assigned")
            registry._complete_run_request(request, "old result")
            assert tasks.get_task(task_id) == finished
            registry.daemon_store.mark_command_completed("sbx_alice", {
                "type": "run.completed", "commandId": command["id"],
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": "codex", "exitCode": 0,
            })
            SessionController(_sessions).continue_session(command["sessionId"])
            revived = registry.daemon_store.update_run_request(request["id"], {
                "status": "running", "currentCommandId": None, "currentRunId": None,
            })
            registry._enqueue_current_assignment(revived)
            assert registry.daemon_store.get_run_request(request["id"])["status"] == "failed"
            assert registry.daemon_store.queued_command_count("sbx_alice") == 0
            # Nothing else runs for the thread, so it closes instead of reading
            # `running` forever; the task stays with its new owner.
            thread = _sessions.get_session(command["sessionId"])
            assert thread["status"] == "failed"
            assert "moved to another run" in thread["finalOutcome"]
            assert tasks.get_task(task_id) == finished

    asyncio.run(run_flow())


@pytest.mark.parametrize("policy, expected", [("automatic", "done"), ("human", "review")])
def test_a_round_that_reports_done_closes_the_task(policy, expected) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = task_store.create_task({"title": "Migrate billing", "acceptancePolicy": policy})
            command = await _run_task_round(registry, backend, task["id"])

            assert command["state"]["round_result_file"] == ".relay/round-result.json"
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "migrated",
                    "roundResult": {"status": "done", "note": "tables migrated"},
                },
                "node_token",
            )

            assert task_store.get_task(task["id"])["status"] == expected

    asyncio.run(run_flow())


def test_a_blocked_round_waits_for_a_human_instead_of_closing() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, task_store, registry = _round_result_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = task_store.create_task({"title": "Migrate billing"})
            command = await _run_task_round(registry, backend, task["id"])
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "partial",
                    "roundResult": {"status": "blocked", "note": "needs credentials"},
                },
                "node_token",
            )

            # An action round used to close the task out on exit 0 alone.
            blocked = task_store.get_task(task["id"])
            assert blocked["status"] == "waiting_for_human"
            assert "continuationSessionId" not in blocked
            outcome = sessions.get_session(command["sessionId"])["finalOutcome"]
            assert "is blocked" in outcome
            assert "needs credentials" in outcome

    asyncio.run(run_flow())


def test_an_unfinished_round_queues_the_task_for_another_round() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = task_store.create_task({"title": "Migrate billing"})
            command = await _run_task_round(registry, backend, task["id"])
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "partial",
                    "roundResult": {"status": "continue", "note": "schema left"},
                },
                "node_token",
            )

            queued = task_store.get_task(task["id"])
            assert queued["status"] == "assigned"
            assert queued["roundCount"] == 1
            # The next round resumes this thread: a fresh one would start
            # without any of the work this round already did.
            assert queued["continuationSessionId"] == command["sessionId"]
            assert queued["lastRoundResult"]["status"] == "continue"

    asyncio.run(run_flow())


def test_a_clean_silent_turn_retires_a_previous_continuation_without_inventing_a_claim():
    with TemporaryDirectory() as root:
        _, tasks, registry = _round_result_registry(root)
        task = tasks.create_task({"title": "Finish the export"})
        tasks.record_round(task["id"], round_result={"status": "continue", "note": "Still working"},
                           continuation_session_id="previous", round_count=1)
        command = asyncio.run(_run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"]))
        _complete_round_turn(registry, command)
        closed = tasks.get_task(task["id"])
        assert closed["status"] == "done"
        assert "lastRoundResult" not in closed
        assert "continuationSessionId" not in closed
        assert closed["roundCount"] == 1


def test_success_without_a_verdict_does_not_retry_or_wait() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = task_store.create_task({"title": "Migrate billing"})
            command = await _run_task_round(registry, backend, task["id"])
            _complete_round_turn(registry, command)
            assert registry.take_commands("sbx_alice", "node_token") == []
            closed = task_store.get_task(task["id"])
            assert closed["status"] == "done"
            assert not closed.get("waitingRequest")

    asyncio.run(run_flow())


def test_a_malformed_round_result_is_ignored_rather_than_steering_the_task() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            backend = ServerDaemonNodeBackend(registry)
            task = task_store.create_task({"title": "Migrate billing"})
            command = await _run_task_round(registry, backend, task["id"])
            malformed = {"roundResult": {"status": "whatever-i-want", "note": "trust me"}}
            _complete_round_turn(registry, command, **malformed)
            assert registry.take_commands("sbx_alice", "node_token") == []

            assert task_store.get_task(task["id"])["status"] == "done"

    asyncio.run(run_flow())


def test_handoff_notes_are_named_per_thread_on_a_shared_node_workspace() -> None:
    # Records always name the thread, even inside its isolated workspace.
    assert handoff_file("ses_alpha", "thread") == ".relay/threads/ses_alpha/HANDOFF.md"
    # A legacy node-root session shares its workspace with every other thread
    # that ran on the node; its records use the same thread directory convention.
    assert handoff_file("ses_alpha", "node-root") == ".relay/threads/ses_alpha/HANDOFF.md"
    assert handoff_file("ses_beta", "node-root") == ".relay/threads/ses_beta/HANDOFF.md"


@pytest.mark.parametrize("records_dir", ["threads", ".threads", ".relay/threads"])
def test_task_and_chat_runs_have_a_shared_checkpoint_path(records_dir: str) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces", *{
                        ".threads": ["dot-thread-records"],
                        ".relay/threads": ["dot-thread-records", "relay-thread-records"],
                    }.get(records_dir, [])],
                    "status": "ready",
                },
                "ui_token",
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "just chatting",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [chat_command] = registry.take_commands("sbx_alice", "node_token")
            assert chat_command["state"]["progress_file"] == f"{records_dir}/{chat_command['sessionId']}/HANDOFF.md"
            assert "round_result_file" not in chat_command["state"]
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": chat_command["id"],
                    "sessionId": chat_command["sessionId"],
                    "runId": chat_command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "chatted",
                },
                "node_token",
            )

            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "migrate the billing tables",
                    "assignments": [{"agent": "codex"}],
                    "taskId": "tsk_billing",
                },
            )
            [task_command] = registry.take_commands("sbx_alice", "node_token")

            assert task_command["workspaceLayout"] == "thread"
            assert task_command["state"]["progress_file"] == f"{records_dir}/{task_command['sessionId']}/HANDOFF.md"

    asyncio.run(run_flow())


def test_streaming_output_defers_the_run_timeout(monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "a long job",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            [request] = daemon_store.list_active_run_requests("sbx_alice")
            # Dispatched well past the idle timeout: only fresh progress can
            # keep this alive, and it stays inside the absolute cap.
            dispatched_at = datetime.now(UTC) - timedelta(hours=1)
            daemon_store.update_run_request(
                request["id"],
                {"currentStartedAt": dispatched_at.isoformat().replace("+00:00", "Z")},
            )
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.output",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "stream": "stdout",
                    "text": "still working",
                    "sequence": 0,
                },
                "node_token",
            )

            registry.reap_stale_runs()

            assert session_store.get_session(session["id"])["status"] == "running"
            assert len(daemon_store.list_active_run_requests("sbx_alice")) == 1

            monkeypatch.setattr(
                "relay.daemon_registry.config.DAEMON_RUN_MAX_DURATION_MS", 1
            )
            # The first pass leased the request for recovery; release it so
            # this pass sees it again.
            with daemon_store.engine.begin() as conn:
                conn.execute(
                    update(daemon_store.run_requests).values(recovery_after=None)
                )
            registry.reap_stale_runs()

            reaped = session_store.get_session(session["id"])
            assert reaped["status"] == "running"
            [stopping] = daemon_store.list_active_run_requests("sbx_alice")
            assert "maximum duration" in stopping["error"]

    monkeypatch.setattr("relay.daemon_registry.config.DAEMON_RUN_TIMEOUT_MS", 60_000)
    asyncio.run(run_flow())


def test_a_silent_run_stays_alive_while_its_daemon_holds_the_lease() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "a long silent build",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            [request] = daemon_store.list_active_run_requests("sbx_alice")
            dispatched_at = datetime.now(UTC) - timedelta(hours=1)
            daemon_store.update_run_request(
                request["id"],
                {"currentStartedAt": dispatched_at.isoformat().replace("+00:00", "Z")},
            )

            # The agent has printed nothing, but the daemon still holds the
            # command lease: the run is working, not hung.
            registry.renew_active_command_leases(
                "sbx_alice", "node_token", [(command["id"], command.get("leaseId"))]
            )
            registry.reap_stale_runs()

            assert session_store.get_session(session["id"])["status"] == "running"
            assert len(daemon_store.list_active_run_requests("sbx_alice")) == 1

    asyncio.run(run_flow())


def test_run_progress_is_persisted_at_most_once_per_interval() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "a chatty job",
                    "assignments": [{"agent": "codex"}],
                },
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            writes = []

            @event.listens_for(daemon_store.engine, "before_cursor_execute")
            def observe_progress(_conn, _cursor, statement, _parameters, _context, _many):
                if statement.startswith("UPDATE daemon_run_requests") and "current_progress_at" in statement:
                    writes.append(statement)
            for sequence in range(25):
                registry.handle_event(
                    "sbx_alice",
                    {
                        "type": "run.output",
                        "commandId": command["id"],
                        "sessionId": command["sessionId"],
                        "runId": command["runId"],
                        "agent": "codex",
                        "stream": "stdout",
                        "text": f"chunk {sequence}",
                        "sequence": sequence,
                    },
                    "node_token",
                )

            assert len(writes) == 1
            assert "assignments=" not in writes[0]
            assert "current_command_id =" in writes[0].partition("WHERE")[2]
            [request] = daemon_store.list_active_run_requests("sbx_alice")
            assert request.get("currentProgressAt")

            replacement_id = new_database_id()
            daemon_store.update_run_request(request["id"], {"currentCommandId": replacement_id})
            registry._note_run_progress(request["id"], command["id"], runtime_started=True)
            unchanged = daemon_store.get_run_request(request["id"])
            assert unchanged["currentProgressAt"] == request["currentProgressAt"]
            assert unchanged["state"] == request["state"]

            registry._note_run_progress(request["id"], replacement_id, runtime_started=True)
            assert daemon_store.get_run_request(request["id"])["state"] == {
                **request["state"], RUNTIME_STARTED_COMMAND_STATE_KEY: replacement_id,
            }

    asyncio.run(run_flow())


@pytest.mark.parametrize("renewal_due", [False, True])
def test_running_heartbeat_reads_only_lease_fields(tmp_path, renewal_due):
    daemons = make_daemon_store(tmp_path)
    sessions = make_session_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, daemons)
    node_id, command_id = new_database_id(), new_database_id()
    session_id = sessions.create_session({"taskGoal": "Running", "workspacePath": "/work"})["id"]
    registry.register({
        "sandboxId": node_id, "token": "node_token", "status": "ready",
        "supportedAgents": ["codex"], "protocolVersion": 1,
    })
    request = daemons.create_run_request({
        "nodeId": node_id, "sessionId": session_id, "taskGoal": "Running", "state": {"keep": True},
        "assignments": [{"executorKind": "codex", "mode": "action"}], "currentCommandId": command_id,
    })
    daemons.enqueue_command(node_id, {
        "id": command_id, "type": "run.start", "sessionId": session_id, "runId": new_database_id(),
        "agent": "codex", "taskGoal": "Running", "_runRequestId": request["id"],
    })
    [claimed] = daemons.take_queued_commands(node_id)
    leases = [(command_id, claimed["leaseId"])]
    assert registry.heartbeat(node_id, "node_token", [(command_id, "wrong-lease")])["commandLeases"] == []
    assert "_deliveryAcknowledged" not in daemons.get_command(command_id)["command"]
    registry.heartbeat(node_id, "node_token", leases)
    assert daemons.get_command(command_id)["command"]["_deliveryAcknowledged"] is True
    if renewal_due:
        with daemons.engine.begin() as conn:
            conn.execute(update(daemons.commands).where(daemons.commands.c.id == command_id)
                         .values(lease_expires_at=datetime.now(UTC) - timedelta(seconds=1)))
    registry._last_progress_persisted_at.clear()
    statements = []

    @event.listens_for(daemons.engine, "before_cursor_execute")
    def capture(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement)

    heartbeat = registry.heartbeat(node_id, "node_token", leases)

    lease = heartbeat["commandLeases"][0]
    assert lease["leaseId"] == claimed["leaseId"]
    if renewal_due:
        assert datetime.fromisoformat(lease["leaseExpiresAt"]) > datetime.now(UTC)
    assert not heartbeat["settledCommandIds"]
    command_reads = [sql.partition("FROM daemon_commands")[0] for sql in statements
                     if sql.startswith("SELECT") and "FROM daemon_commands" in sql]
    assert command_reads
    assert all("daemon_commands.command," not in columns for columns in command_reads)
    assert not any(sql.startswith("SELECT") and "FROM daemon_run_requests" in sql for sql in statements)
    assert daemons.get_run_request(request["id"])["currentProgressAt"]


def test_workspace_path_comparison_does_not_follow_symlinks() -> None:
    with TemporaryDirectory() as root:
        target = Path(root) / "target"
        target.mkdir()
        alias = Path(root) / "alias"
        alias.symlink_to(target, target_is_directory=True)

        assert not workspace_paths_match(str(alias), str(target))


def test_logical_assignment_validation_fails_closed_without_stores() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            with pytest.raises(ValueError, match="require agent and placement stores"):
                await ServerDaemonNodeBackend(registry).run(
                    "sbx_alice",
                    {
                        "taskGoal": "must validate",
                        "agentFirst": True,
                        "assignments": [
                            {
                                "agent": "codex",
                                "agentId": "agent_1",
                                "placementId": "placement_1",
                                "daemonNodeId": "sbx_alice",
                            }
                        ],
                    },
                )

    asyncio.run(run_flow())


def test_daemon_registration_rejects_wrong_node_token() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )

        with pytest.raises(PermissionError, match="token does not match"):
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "wrong_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )


def test_new_daemon_records_store_only_split_credential_hashes() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )

        node = registry.get("sbx_alice") or {}
        assert node["uiTokenHash"].startswith("sha256:")
        assert node["nodeTokenHash"].startswith("sha256:")
        assert "token" not in node
        assert "tokenHash" not in node
        assert "nodeToken" not in node


def test_database_daemon_store_redacts_plaintext_node_token() -> None:
    with TemporaryDirectory() as root:
        store = DatabaseDaemonStore(f"sqlite:///{root}/daemon.db", create_schema=True)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "provisioning",
                "agents": {"codex": "unknown"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
                "lastError": "Waiting for daemon node registration.",
            }
        )

        [node] = store.list_nodes()
        assert node["id"] == "sbx_alice"
        assert node["nodeTokenHash"] == "sha256:hash"
        assert "nodeToken" not in node
        assert node["token"] is None


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_registry_restart_does_not_recover_plaintext_node_token(store_factory) -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        registry = DaemonNodeRegistry(session_store, store_factory(root))
        _sandbox, _ui_token, node_token = registry.provision_pending(
            "alice", "/workspace/alice", node_location=None
        )

        assert registry.control_panel_nodes()[0]["nodeToken"] == node_token

        restarted = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        assert "nodeToken" not in restarted.control_panel_nodes()[0]


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_registry_restart_keeps_agents_ready_when_live_daemon_resumes_polling(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )

        restarted = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        restarted.renew_active_command_leases("sbx_alice", "node_token", [])
        node = restarted.monitor_nodes()[0]

        assert node["online"] is True
        assert node["agents"]["codex"] == "ready"


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_registry_restart_does_not_revive_retired_daemon_on_poll(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        registry.register(
            {
                "sandboxId": "sbx_retired",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        registry.fence_managed_node("sbx_retired")

        restarted = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        restarted.renew_active_command_leases("sbx_retired", "node_token", [])
        node = restarted.monitor_nodes()[0]

        assert node["status"] == "stopped"
        assert node["online"] is False
        assert node["agents"]["codex"] == "unknown"


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_registry_persists_computer_display_name(store_factory) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspaceId": "mch_alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )

        registry.set_display_name("sbx_alice", "Office Mac")

        restarted = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        assert restarted.get("sbx_alice")["displayName"] == "Office Mac"


@pytest.mark.parametrize(
    "store_factory",
    [
        lambda root: DatabaseDaemonStore(
            f"sqlite:///{root}/daemon.db", create_schema=True
        ),
    ],
)
def test_daemon_store_persists_sandbox_mode_and_node_location(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "sandboxMode": "boxlite",
                "nodeLocation": "user-device",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )

        [node] = store.list_nodes()
        assert node["sandboxMode"] == "boxlite"
        assert node["nodeLocation"] == "user-device"


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_persists_canonical_workspace_id(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(store_node_payload())

        [node] = store.list_nodes()
        assert node["workspaceId"] == "repo:relay"


def test_multi_node_workflow_is_rejected_even_with_shared_workspace_id() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            backend = ServerDaemonNodeBackend(registry)
            for node_id, executor, workspace_path in (
                ("node_a", "claude", "/mnt/a/relay"),
                ("node_b", "codex", "D:/work/relay"),
            ):
                registry.register(
                    {
                        "sandboxId": node_id,
                        "userId": "alice",
                        "token": f"token_{node_id}",
                        "workspacePath": workspace_path,
                        "workspaceId": "repo:relay",
                        "protocolVersion": 1,
                        "supportedAgents": [executor],
                        "capabilities": ["workspace-scope", "thread-workspaces"],
                        "status": "ready",
                    },
                    f"ui_{node_id}",
                )

            with pytest.raises(
                ValueError,
                match="collaboration requires every agent to run on the same node",
            ):
                await backend.run(
                    "node_a",
                    {
                        "taskGoal": "research then implement",
                        "agentFirst": True,
                        "actorUserId": "alice",
                        "assignments": [
                            {
                                "agent": "claude",
                                "daemonNodeId": "node_a",
                            },
                            {
                                "agent": "codex",
                                "daemonNodeId": "node_b",
                            },
                        ],
                    },
                )

            assert registry.take_commands("node_a", "token_node_a") == []
            assert registry.take_commands("node_b", "token_node_b") == []

    asyncio.run(run_flow())


def test_same_node_workflow_revalidates_placement_before_next_enqueue() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            agents = make_agent_store(root)
            placements = make_agent_placement_store(root)
            backend = ServerDaemonNodeBackend(
                registry,
                agent_store=agents,
                agent_placement_store=placements,
            )
            researcher = agents.create_agent(
                "alice", {"displayName": "Researcher", "executorKind": "claude", "defaultRole": "implementer"}
            )
            builder = agents.create_agent(
                "alice", {"displayName": "Builder", "executorKind": "codex", "defaultRole": "implementer"}
            )
            first_placement = placements.create_placement(
                researcher,
                "node_a",
                {"workspacePolicy": {"kind": "shared-path"}},
            )
            second_placement = placements.create_placement(
                builder,
                "node_a",
                {"workspacePolicy": {"kind": "shared-path"}},
            )
            registry.register(
                {
                    "sandboxId": "node_a",
                    "userId": "alice",
                    "token": "token_node_a",
                    "workspacePath": "/work/node_a",
                    "workspaceId": "repo:relay",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude", "codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_node_a",
            )

            session = await backend.run(
                "node_a",
                {
                    "taskGoal": "research then implement",
                    "agentFirst": True,
                    "actorUserId": "alice",
                    "assignments": [
                        {
                            "agentId": researcher["id"],
                            "agent": "claude",
                            "agentVersion": researcher["version"],
                            "placementId": first_placement["id"],
                            "daemonNodeId": "node_a",
                            "workspacePolicy": {"kind": "shared-path"},
                            },
                        {
                            "agentId": builder["id"],
                            "agent": "codex",
                            "agentVersion": builder["version"],
                            "placementId": second_placement["id"],
                            "daemonNodeId": "node_a",
                            "workspacePolicy": {"kind": "shared-path"},
                            },
                    ],
                },
            )
            [first] = registry.take_commands("node_a", "token_node_a")
            placements.update_placement(
                second_placement["id"], {"desiredState": "removed"}
            )
            registry.handle_event(
                "node_a",
                {
                    "type": "run.completed",
                    "commandId": first["id"],
                    "sessionId": session["id"],
                    "runId": first["runId"],
                    "agent": "claude",
                    "exitCode": 0,
                    "agentLog": "findings",
                },
                "token_node_a",
            )

            assert registry.take_commands("node_a", "token_node_a") == []
            assert session_store.get_session(session["id"])["status"] == "failed"

    asyncio.run(run_flow())


def test_database_daemon_store_claims_queued_commands_once() -> None:
    with TemporaryDirectory() as root:
        store = DatabaseDaemonStore(f"sqlite:///{root}/daemon.db", create_schema=True)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        store.enqueue_command(
            "sbx_alice",
            {
                "id": "00000000-0000-4000-8000-000000000001",
                "type": "run.start",
                "sessionId": "ses_1",
                "runId": "00000000-0000-4000-8000-000000000002",
                "agent": "codex",
                "taskGoal": "fix auth",
            },
        )

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(
                pool.map(lambda _: store.take_queued_commands("sbx_alice"), range(2))
            )

        claimed = [command for commands in results for command in commands]
        assert [command["id"] for command in claimed] == [
            "00000000-0000-4000-8000-000000000001"
        ]
        assert store.queued_command_count("sbx_alice") == 0


def test_database_daemon_store_preserves_artifact_snapshot_state() -> None:
    with TemporaryDirectory() as root:
        store = DatabaseDaemonStore(f"sqlite:///{root}/daemon.db", create_schema=True)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        request = store.create_run_request(
            {
                "nodeId": "sbx_alice",
                "sessionId": "ses_1",
                "taskGoal": "generate deck",
                "assignments": [{"agent": "codex"}],
                "state": {"task_goal": "generate deck"},
            }
        )

        updated = store.update_run_request(
            request["id"],
            {
                "currentCommandId": "00000000-0000-4000-8000-000000000003",
                "currentRunId": "00000000-0000-4000-8000-000000000004",
                "currentAgent": "codex",                "currentStartedAt": "2026-06-30T00:00:00.000Z",
                "state": {
                    "task_goal": "generate deck",
                    "_relay_artifact_snapshot": {
                        "/workspace/alice/existing.pptx": {"mtime": 1.0, "bytes": 10},
                    },
                },
            },
        )

        assert (
            updated["state"]["_relay_artifact_snapshot"][
                "/workspace/alice/existing.pptx"
            ]["bytes"]
            == 10
        )
        assert store.run_request_for_command("00000000-0000-4000-8000-000000000003")[
            "state"
        ]["_relay_artifact_snapshot"]


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_active_runs_carry_logical_agent_and_placement(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(store_node_payload())
        store.enqueue_command(
            "sbx_alice",
            {
                **run_start_command(
                    "00000000-0000-4000-8000-000000000005",
                    "00000000-0000-4000-8000-000000000006",
                ),
                "logicalAgentId": "agent_builder",
                "placementId": "placement_1",
            },
        )

        run = store.list_active_runs("sbx_alice")[0]
        assert run["logicalAgentId"] == "agent_builder"
        assert run["placementId"] == "placement_1"

        projected = daemon_active_run(run)
        assert projected["logicalAgentId"] == "agent_builder"
        assert projected["placementId"] == "placement_1"


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_prunes_terminal_records_but_keeps_active_records(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(store_node_payload())
        for index in range(3):
            command = run_start_command(
                f"00000000-0000-4000-8000-00000000001{index}",
                f"00000000-0000-4000-8000-00000000002{index}",
            )
            store.enqueue_command("sbx_alice", command)
            store.mark_command_completed(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                },
            )
        active = run_start_command(
            "00000000-0000-4000-8000-000000000030",
            "00000000-0000-4000-8000-000000000031",
        )
        store.enqueue_command("sbx_alice", active)

        pruned_by_cap = store.prune_terminal_records(
            retention_seconds=365 * 24 * 60 * 60, per_node_limit=1
        )
        assert pruned_by_cap["commands"] == 2
        assert pruned_by_cap["runs"] == 2
        assert store.queued_command_count("sbx_alice") == 1
        assert [run["runId"] for run in store.list_active_runs("sbx_alice")] == [
            "00000000-0000-4000-8000-000000000031"
        ]

        pruned_by_age = store.prune_terminal_records(
            retention_seconds=0, per_node_limit=100
        )
        assert pruned_by_age["commands"] == 1
        assert pruned_by_age["runs"] == 1
        [command] = store.take_queued_commands("sbx_alice")
        assert command["id"] == "00000000-0000-4000-8000-000000000030"


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_does_not_log_node_heartbeats(store_factory) -> None:
    """Heartbeats are already materialized on the node row; logging them as
    events costs one insert per daemon poll and nothing ever reads them."""
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(store_node_payload())

        for _ in range(5):
            updated = store.mark_node_seen("sbx_alice")

        assert updated["lastSeenAt"]
        assert store.get_node("sbx_alice")["lastSeenAt"] == updated["lastSeenAt"]
        assert "daemon.node.seen" not in stored_daemon_event_types(store)


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_daemon_store_prunes_command_events_but_keeps_node_lifecycle(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(store_node_payload())
        command = run_start_command("cmd_done", "run_done")
        store.enqueue_command("sbx_alice", command)
        store.mark_command_completed(
            "sbx_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 0,
            },
        )
        store.unassign_node_user("sbx_alice")

        before = stored_daemon_event_types(store)
        assert any(event.startswith("daemon.command.") for event in before)

        pruned = store.prune_terminal_records(retention_seconds=0, per_node_limit=0)

        assert pruned["events"] > 0
        after = stored_daemon_event_types(store)
        assert not any(event.startswith("daemon.command.") for event in after)
        assert "daemon.node.registered" in after
        assert "daemon.node.unassigned" in after


def test_daemon_poll_heartbeats_are_throttled_before_reaching_the_store() -> None:
    """An idle long poll touches the registry several times per second; only a
    bounded fraction of those may reach the durable node row."""

    class CountingLocalDaemonStore(DatabaseDaemonStore):
        def __init__(self, root: str):
            super().__init__(sqlite_url(root), create_schema=True)
            self.mark_seen_calls = 0

        def mark_node_seen(self, node_id, patch=None, *, polled=None):
            self.mark_seen_calls += 1
            return super().mark_node_seen(node_id, patch, polled=polled)

        def touch_node_observation(self, observed, **kwargs):
            self.mark_seen_calls += 1
            return super().touch_node_observation(observed, **kwargs)

    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = CountingLocalDaemonStore(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        daemon_store.mark_seen_calls = 0

        for _ in range(20):
            registry.available_command_count("sbx_alice", "node_token")

        assert daemon_store.mark_seen_calls == 1
        # This replica's own liveness view stays fresh on every poll.
        assert registry.sandboxes["sbx_alice"]["lastSeenAt"]

        # A status transition must persist immediately, throttle or not.
        registry.sandboxes["sbx_alice"] = {
            **registry.sandboxes["sbx_alice"],
            "status": "stopped",
        }
        registry.available_command_count("sbx_alice", "node_token")
        assert daemon_store.mark_seen_calls == 2
        assert registry.sandboxes["sbx_alice"]["status"] == "ready"


@pytest.mark.parametrize("node_location", ["user-device", "managed"])
def test_explicit_heartbeat_renews_local_and_managed_node_leases(
    node_location: str,
) -> None:
    with TemporaryDirectory() as root:
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(
            make_session_store(root), daemon_store, liveness_timeout_ms=15_000
        )
        registry.register(
            {
                "sandboxId": f"node_{node_location}",
                "userId": "alice",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            authorized_node_location="user-device",
        )
        node_id = f"node_{node_location}"
        registry.sandboxes[node_id] = {
            **registry.sandboxes[node_id],
            "nodeLocation": node_location,
            **(
                {"managedNodeId": "computer_alice"}
                if node_location == "managed"
                else {}
            ),
            "status": "stopped",
            "lastSeenAt": "2020-01-01T00:00:00.000Z",
        }
        daemon_store.register_node(registry.sandboxes[node_id])

        heartbeat = registry.heartbeat(node_id, "node_token")

        assert heartbeat["intervalMs"] == 3_000
        assert heartbeat["timeoutMs"] == 15_000
        assert heartbeat["features"] == ["poll-liveness", "state", "durable-reports", "transport-status", "report-batches", "admission-retry", "report-receipt-release", "computer-load", "gzip-reports", "memory-pressure"]
        assert heartbeat["observedAt"] != "2020-01-01T00:00:00.000Z"
        assert registry.get(node_id)["status"] == "ready"
        assert registry.get(node_id)["nodeLocation"] == node_location


def test_retired_node_cannot_renew_explicit_heartbeat() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        registry.register(
            {
                "sandboxId": "node_retired",
                "userId": "alice",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            }
        )
        registry.sandboxes["node_retired"]["retiredAt"] = "2026-07-30T00:00:00.000Z"

        with pytest.raises(PermissionError, match="Retired daemon node"):
            registry.heartbeat("node_retired", "node_token")


def test_durable_heartbeat_is_visible_to_another_registry_replica() -> None:
    with TemporaryDirectory() as root:
        daemon_store = make_daemon_store(root)
        first = DaemonNodeRegistry(make_session_store(root), daemon_store)
        first.register(
            {
                "sandboxId": "node_shared",
                "userId": "alice",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            }
        )
        second = DaemonNodeRegistry(make_session_store(root), daemon_store)
        second.sandboxes["node_shared"] = {
            **second.sandboxes["node_shared"],
            "status": "stopped",
            "lastSeenAt": "2020-01-01T00:00:00.000Z",
        }

        first.heartbeat("node_shared", "node_token")
        [observed] = second.monitor_nodes()

        assert observed["online"] is True
        assert observed["stale"] is False
        assert observed["status"] == "ready"


def test_explicit_heartbeat_renews_active_command_leases() -> None:
    class LeaseTrackingStore(DatabaseDaemonStore):
        def __init__(self, root: str):
            super().__init__(sqlite_url(root), create_schema=True)
            self.renewals: list[tuple[str, list[tuple[str, str | None]], float]] = []

        def renew_command_leases(self, node_id, leases, *, lease_seconds):
            self.renewals.append((node_id, leases, lease_seconds))
            return super().renew_command_leases(
                node_id, leases, lease_seconds=lease_seconds
            )

    with TemporaryDirectory() as root:
        daemon_store = LeaseTrackingStore(root)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        registry.register(
            {
                "sandboxId": "node_busy",
                "userId": "alice",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "busy",
            }
        )

        registry.heartbeat("node_busy", "node_token", [("command_one", "lease_one")])

        assert daemon_store.renewals == [
            ("node_busy", [("command_one", "lease_one")], 60.0)
        ]


def test_node_monitoring_and_selection_use_grouped_store_queries() -> None:
    class CountingLocalDaemonStore(DatabaseDaemonStore):
        def __init__(self, root: str):
            super().__init__(sqlite_url(root), create_schema=True)
            self.active_run_calls: list[str | None] = []
            self.queued_count_calls = 0
            self.queued_counts_calls = 0

        def list_active_runs(
            self, node_id: str | None = None, **kwargs
        ) -> list[dict[str, object]]:
            self.active_run_calls.append(node_id)
            return super().list_active_runs(node_id, **kwargs)

        def queued_command_count(self, node_id: str) -> int:
            self.queued_count_calls += 1
            return super().queued_command_count(node_id)

        def queued_command_counts(self) -> dict[str, int]:
            self.queued_counts_calls += 1
            return super().queued_command_counts()

    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = CountingLocalDaemonStore(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        registry.register(
            {
                "sandboxId": "sbx_bob",
                "userId": "bob",
                "token": "node_token_bob",
                "workspacePath": "/workspace/bob",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token_bob",
        )
        daemon_store.active_run_calls = []
        daemon_store.queued_count_calls = 0
        daemon_store.queued_counts_calls = 0

        assert len(registry.monitor_nodes()) == 2

        # Read-only monitoring no longer runs background recovery.
        assert daemon_store.active_run_calls == [None]
        assert daemon_store.queued_count_calls == 0
        assert daemon_store.queued_counts_calls == 1

        daemon_store.active_run_calls = []
        assert len(registry.list_ready()) == 2
        assert daemon_store.active_run_calls == [None]

        daemon_store.active_run_calls = []
        assert registry.find_by_user("alice")["id"] == "sbx_alice"
        assert daemon_store.active_run_calls == [None]


def test_backend_dispatch_loads_active_runs_once_for_all_assignments() -> None:
    class CountingLocalDaemonStore(DatabaseDaemonStore):
        def __init__(self, root: str):
            super().__init__(sqlite_url(root), create_schema=True)
            self.active_run_calls: list[str | None] = []

        def list_active_runs(
            self, node_id: str | None = None, **kwargs
        ) -> list[dict[str, object]]:
            self.active_run_calls.append(node_id)
            return super().list_active_runs(node_id, **kwargs)

    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            daemon_store = CountingLocalDaemonStore(root)
            registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude", "codex", "pi"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            daemon_store.active_run_calls = []

            await ServerDaemonNodeBackend(registry).run(
                "sbx_alice",
                {
                    "taskGoal": "dispatch a pipeline",
                    "assignments": [
                        {"agent": "claude"},
                        {"agent": "codex"},
                        {"agent": "pi"},
                    ],
                },
            )

            assert daemon_store.active_run_calls == [None]

    asyncio.run(run_flow())


@pytest.mark.parametrize(
    "store_factory",
    [
        lambda root: DatabaseDaemonStore(
            f"sqlite:///{root}/daemon.db", create_schema=True
        ),
    ],
)
def test_daemon_store_reclaims_expired_command_leases(store_factory, monkeypatch) -> None:
    # Queue counts and lease claims must see the same clock.
    now = "2026-06-13T00:00:00.000Z"
    for module in (
        "daemon.commands", "daemon.command_leases", "daemon.nodes", "daemon.workspace_responses",
    ):
        monkeypatch.setattr(f"relay.persistence.{module}.now_iso", lambda: now)
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        store.enqueue_command(
            "sbx_alice",
            {
                "id": "00000000-0000-4000-8000-000000000040",
                "type": "workspace.list",
                "path": ".",
                "sessionId": "ses_1",
                "runId": "00000000-0000-4000-8000-000000000041",
                "agent": "codex",
                "taskGoal": "fix auth",
            },
        )

        assert store.queued_command_count("sbx_alice") == 1
        assert store.queued_command_counts() == {"sbx_alice": 1}
        [first] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        assert first["id"] == "00000000-0000-4000-8000-000000000040"
        assert first["status"] == "dispatched"
        assert first["attempt"] == 1
        assert first["leaseId"].startswith("lease_")
        assert first["leaseExpiresAt"]
        assert store.queued_command_count("sbx_alice") == 0
        assert store.queued_command_counts() == {}
        assert store.take_queued_commands("sbx_alice") == []

        now = "2026-06-13T00:00:00.080Z"

        assert store.queued_command_count("sbx_alice") == 1
        assert store.queued_command_counts() == {"sbx_alice": 1}
        [second] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        assert second["id"] == "00000000-0000-4000-8000-000000000040"
        assert second["attempt"] == 2
        assert second["leaseId"] != first["leaseId"]


@pytest.mark.parametrize(
    "store_factory",
    [
        lambda root: DatabaseDaemonStore(
            f"sqlite:///{root}/daemon.db", create_schema=True
        ),
    ],
)
def test_daemon_store_retries_cancel_until_target_run_is_terminal(
    store_factory,
) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        store.enqueue_command(
            "sbx_alice",
            {
                "id": "00000000-0000-4000-8000-000000000050",
                "type": "run.cancel",
                "commandId": "00000000-0000-4000-8000-000000000051",
                "sessionId": "ses_1",
                "runId": "00000000-0000-4000-8000-000000000052",
                "agent": "codex",
                "reason": "no longer needed",
            },
        )

        [first] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        assert first["command"]["type"] == "run.cancel"
        assert first["attempt"] == 1

        time.sleep(0.08)

        [second] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        assert second["id"] == first["id"]
        assert second["attempt"] == 2
        store.mark_cancel_commands_completed(
            "sbx_alice", "00000000-0000-4000-8000-000000000051"
        )
        assert store.take_queued_commands("sbx_alice") == []


@pytest.mark.parametrize(
    "store_factory",
    [
        lambda root: DatabaseDaemonStore(
            f"sqlite:///{root}/daemon.db", create_schema=True
        ),
    ],
)
def test_daemon_store_renews_active_command_leases(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        store.enqueue_command(
            "sbx_alice",
            {
                "id": "00000000-0000-4000-8000-000000000060",
                "type": "run.start",
                "sessionId": "ses_1",
                "runId": "00000000-0000-4000-8000-000000000061",
                "agent": "codex",
                "taskGoal": "fix auth",
            },
        )

        [first] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        time.sleep(0.08)
        store.renew_command_leases(
            "sbx_alice", [(first["id"], first["leaseId"])], lease_seconds=10
        )

        assert store.take_queued_commands("sbx_alice") == []


@pytest.mark.parametrize(
    "store_factory",
    [
        lambda root: DatabaseDaemonStore(
            f"sqlite:///{root}/daemon.db", create_schema=True
        ),
    ],
)
def test_daemon_store_does_not_renew_a_superseded_delivery(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "nodeToken": "tok_secret",
                "nodeTokenHash": "sha256:hash",
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )
        store.enqueue_command(
            "sbx_alice",
            {
                "id": "00000000-0000-4000-8000-000000000070",
                "type": "workspace.list",
                "path": ".",
                "sessionId": "ses_1",
                "runId": "00000000-0000-4000-8000-000000000071",
                "agent": "codex",
                "taskGoal": "fix auth",
            },
        )

        [first] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        time.sleep(0.08)
        [second] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        store.renew_command_leases(
            "sbx_alice", [(first["id"], first["leaseId"])], lease_seconds=10
        )
        time.sleep(0.08)

        [third] = store.take_queued_commands("sbx_alice", lease_seconds=0.05)
        assert third["attempt"] == 3
        assert third["leaseId"] != second["leaseId"]


@pytest.mark.parametrize(
    "store_factory",
    [
        lambda root: DatabaseDaemonStore(
            f"sqlite:///{root}/daemon.db", create_schema=True
        ),
    ],
)
def test_daemon_store_persists_agent_role_maps(store_factory) -> None:
    with TemporaryDirectory() as root:
        store = store_factory(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "workspacePath": "/workspace/alice",
                "status": "ready",
                "agents": {"codex": "ready"},
                "token": None,
                "createdAt": "2026-06-13T00:00:00.000Z",
                "updatedAt": "2026-06-13T00:00:00.000Z",
            }
        )

        store.update_node_agent_role_defaults("sbx_alice", {"codex": "planner"})
        store.update_node_agent_role_overrides("sbx_alice", {"codex": "fixer"})

        assert store.get_node("sbx_alice")["agentRoleDefaults"] == {"codex": "planner"}
        assert store.get_node("sbx_alice")["agentRoleOverrides"] == {"codex": "fixer"}


def test_daemon_run_rejects_ownerless_sessions() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            session = session_store.create_session(
                {
                    "workspacePath": "/workspace/alice",
                    "taskGoal": "legacy ownerless session",
                    "participants": ["human", "claude"],
                }
            )
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            with pytest.raises(PermissionError, match="has no owner"):
                await backend.run(
                    "sbx_alice",
                    {
                        "sessionId": session["id"],
                        "taskGoal": "legacy ownerless session",
                        "assignments": [{"agent": "claude"}],
                    },
                )

    asyncio.run(run_flow())


def test_daemon_run_dispatch_rejects_concurrent_second_claim() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        backend = ServerDaemonNodeBackend(registry)
        registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )

        def run_once() -> str:
            try:
                asyncio.run(
                    backend.run(
                        "sbx_alice",
                        {
                            "taskGoal": "fix auth",
                            "assignments": [{"agent": "codex"}],
                        },
                    )
                )
                return "started"
            except ValueError as error:
                return str(error)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: run_once(), range(2)))

        assert results.count("started") == 1
        assert any("no available execution slot" in result for result in results)


def test_set_disabled_agents_blocks_dispatch_and_survives_restart() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["claude", "codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )

            registry.set_disabled_agents("sbx_alice", ["codex"])
            assert registry.get("sbx_alice")["disabledAgents"] == ["codex"]
            registry.set_agent_role_defaults(
                "sbx_alice", {"claude": "planner", "codex": "fixer"}
            )
            registry.set_agent_role_overrides("sbx_alice", {"claude": "tester"})
            assert registry.get("sbx_alice")["agentRoleDefaults"] == {
                "claude": "planner",
                "codex": "fixer",
            }
            assert registry.get("sbx_alice")["agentRoleOverrides"] == {
                "claude": "tester"
            }

            with pytest.raises(ValueError, match="disabled agent\\(s\\): codex"):
                await backend.run(
                    "sbx_alice",
                    {
                        "taskGoal": "review auth",
                        "assignments": [{"agent": "codex"}],
                    },
                )

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "implement auth",
                    "assignments": [{"agent": "claude"}],
                },
            )
            assert session["status"] == "running"

            registry2 = DaemonNodeRegistry(
                make_session_store(root), make_daemon_store(root)
            )
            assert registry2.get("sbx_alice")["disabledAgents"] == ["codex"]
            assert registry2.get("sbx_alice")["agentRoleDefaults"] == {
                "claude": "planner",
                "codex": "fixer",
            }
            assert registry2.get("sbx_alice")["agentRoleOverrides"] == {
                "claude": "tester"
            }

            registry.set_disabled_agents("sbx_alice", [])
            assert "disabledAgents" not in registry.get("sbx_alice")
            registry.set_agent_role_defaults("sbx_alice", {})
            registry.set_agent_role_overrides("sbx_alice", {})
            assert "agentRoleDefaults" not in registry.get("sbx_alice")
            assert "agentRoleOverrides" not in registry.get("sbx_alice")

            with pytest.raises(ValueError, match="Unknown agent"):
                registry.set_disabled_agents("sbx_alice", ["bogus"])
            with pytest.raises(ValueError, match="Unknown agent"):
                registry.set_agent_role_defaults("sbx_alice", {"bogus": "planner"})
            with pytest.raises(ValueError, match="Unknown agent role"):
                registry.set_agent_role_overrides("sbx_alice", {"claude": "bogus"})

    asyncio.run(run_flow())


def test_effective_agent_roles_use_only_explicit_or_configured_roles() -> None:
    node = {
        "agentRoleDefaults": {"codex": "planner", "claude": "fixer"},
        "agentRoleOverrides": {"codex": "tester"},
    }
    assert effective_role_for_assignment(node, {"agent": "codex"}) == "tester"
    assert effective_role_for_assignment(node, {"agent": "claude"}) == "fixer"
    assert (
        effective_role_for_assignment(
            node, {"agent": "codex", "role": "reviewer"}
        )
        == "reviewer"
    )
    assert effective_role_for_assignment({}, {"agent": "pi"}) is None


def test_daemon_run_records_effective_agent_role_override() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            session_store = make_session_store(root)
            daemon_store = make_daemon_store(root)
            registry = DaemonNodeRegistry(session_store, daemon_store)
            backend = ServerDaemonNodeBackend(registry)
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": "alice",
                    "token": "node_token",
                    "workspacePath": "/workspace/alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                "ui_token",
            )
            registry.set_agent_role_defaults("sbx_alice", {"codex": "planner"})
            registry.set_agent_role_overrides("sbx_alice", {"codex": "fixer"})

            session = await backend.run(
                "sbx_alice",
                {
                    "taskGoal": "implement auth",
                    "assignments": [{"agent": "codex"}],
                },
            )

            stored = session_store.get_session(session["id"])
            assert stored["agentRuns"][0]["role"] == "fixer"

    asyncio.run(run_flow())


def test_register_sanitizes_and_exposes_agent_inventory() -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(session_store, daemon_store)
        registry.register(
            {
                "sandboxId": "sbx_inv",
                "userId": "alice",
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["claude"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
                "agentInventory": {
                    "claude": {
                        "skills": [
                            {
                                "name": "brainstorming",
                                "namespace": "superpowers",
                                "description": "Ideas.",
                            },
                            {"name": "", "description": "dropped: no name"},
                            "not-a-dict",
                        ],
                        "mcpServers": [
                            {
                                "name": "codegraph",
                                "transport": "stdio",
                                "command": "codegraph",
                            },
                            {"name": "remote", "transport": "bogus"},
                        ],
                    },
                    "bogus-agent": {"skills": [{"name": "x"}]},
                    "codex": {"skills": [], "mcpServers": []},
                },
            },
            "ui_token",
        )

        node = next(n for n in registry.control_panel_nodes() if n["id"] == "sbx_inv")
        inventory = node["agentInventory"]
        assert set(inventory.keys()) == {"claude"}  # empty + unknown agents dropped
        assert inventory["claude"]["skills"] == [
            {
                "name": "brainstorming",
                "namespace": "superpowers",
                "description": "Ideas.",
            },
        ]
        assert inventory["claude"]["mcpServers"] == [
            {"name": "codegraph", "transport": "stdio", "command": "codegraph"},
            {"name": "remote", "transport": "stdio"},  # unknown transport coerced
        ]


def test_register_without_inventory_omits_field() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        registry.register(
            {
                "sandboxId": "sbx_none",
                "token": "node_token",
                "protocolVersion": 1,
                "supportedAgents": ["claude"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            },
            "ui_token",
        )
        node = next(n for n in registry.control_panel_nodes() if n["id"] == "sbx_none")
        assert "agentInventory" not in node


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reregistering_a_computer_retires_the_previous_daemon_incarnation(
    store_factory,
) -> None:
    """A Computer is (userId, workspaceId), not a daemon process id.

    A daemon that restarts with a fresh sandboxId used to leave its previous row
    behind as a live node, which is how stale duplicates -- and duplicate
    compatibility agents -- accumulated.
    """
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        for sandbox_id in ("sbx_first", "sbx_second"):
            registry.register(
                {
                    "sandboxId": sandbox_id,
                    "userId": "alice",
                    "token": f"token_{sandbox_id}",
                    "workspaceId": "mch_alice",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                f"ui_{sandbox_id}",
            )

        first = registry.get("sbx_first")
        second = registry.get("sbx_second")
        assert first["retiredAt"]
        assert first["status"] == "stopped"
        assert not second.get("retiredAt")
        assert second["status"] == "ready"


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reregistering_a_computer_keeps_other_computers_live(store_factory) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        for sandbox_id, workspace_id, user in (
            ("sbx_laptop", "mch_laptop", "alice"),
            ("sbx_desktop", "mch_desktop", "alice"),
            ("sbx_bob", "mch_laptop", "bob"),
        ):
            registry.register(
                {
                    "sandboxId": sandbox_id,
                    "userId": user,
                    "token": f"token_{sandbox_id}",
                    "workspaceId": workspace_id,
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces"],
                    "status": "ready",
                },
                f"ui_{sandbox_id}",
            )

        # Different workspace, and same workspace under a different user,
        # are different Computers.
        assert not registry.get("sbx_laptop").get("retiredAt")
        assert not registry.get("sbx_desktop").get("retiredAt")
        assert not registry.get("sbx_bob").get("retiredAt")


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reregistering_the_same_daemon_does_not_retire_itself(store_factory) -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), store_factory(root))
        payload = {
            "sandboxId": "sbx_alice",
            "userId": "alice",
            "token": "node_token",
            "workspaceId": "mch_alice",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", "thread-workspaces"],
            "status": "ready",
        }
        registry.register(dict(payload), "ui_token")
        registry.register(dict(payload), "ui_token")

        node = registry.get("sbx_alice")
        assert not node.get("retiredAt")
        assert node["status"] == "ready"


def test_idempotent_run_request_id_is_a_uuid() -> None:
    """``daemon_run_requests.id`` is a native uuid column, so this must be one.

    A non-uuid id is rejected with InvalidTextRepresentation on every lookup
    and insert, so the dispatch fails and no thread is ever created. Asserted
    on the value itself: a store round-trip would only prove whatever the
    store under test happens to accept.
    """
    from relay.core.run_request_ids import idempotent_run_request_id

    derived = idempotent_run_request_id("claim_ms64xmg1_j1r8cs")

    assert str(UUID(derived)) == derived
    assert derived == idempotent_run_request_id("claim_ms64xmg1_j1r8cs")
    assert derived != idempotent_run_request_id("claim_other")


def test_node_agent_maps_round_trip_through_the_child_table() -> None:
    """The five per-agent maps are stored as daemon_node_agents rows but must
    come back on the node dict exactly as they went in, including staying absent
    when empty."""
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "userId": "alice",
                "status": "ready",
                "agents": {"claude": "ready", "codex": "missing"},
                "agentDetails": {"claude": {"adapter": "cli"}},
                "disabledAgents": ["codex"],
                "agentRoleDefaults": {"claude": "planner"},
                "agentRoleOverrides": {"codex": "reviewer"},
                "createdAt": "2026-07-30T00:00:00.000Z",
                "updatedAt": "2026-07-30T00:00:00.000Z",
            }
        )

        node = store.get_node("sbx_alice")

        assert node["agents"] == {"claude": "ready", "codex": "missing"}
        assert node["agentDetails"] == {"claude": {"adapter": "cli"}}
        assert node["disabledAgents"] == ["codex"]
        assert node["agentRoleDefaults"] == {"claude": "planner"}
        assert node["agentRoleOverrides"] == {"codex": "reviewer"}
        assert store.list_nodes() == [node]


def test_node_agent_maps_stay_absent_when_empty() -> None:
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(
            {
                "id": "sbx_bare",
                "status": "ready",
                "agents": {"claude": "ready"},
                "createdAt": "2026-07-30T00:00:00.000Z",
                "updatedAt": "2026-07-30T00:00:00.000Z",
            }
        )

        node = store.get_node("sbx_bare")

        assert node["agents"] == {"claude": "ready"}
        for key in (
            "agentDetails",
            "disabledAgents",
            "agentRoleDefaults",
            "agentRoleOverrides",
        ):
            assert key not in node


def test_rewriting_a_node_drops_agents_no_longer_reported() -> None:
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        base = {
            "id": "sbx_alice",
            "status": "ready",
            "createdAt": "2026-07-30T00:00:00.000Z",
            "updatedAt": "2026-07-30T00:00:00.000Z",
        }
        store.register_node({**base, "agents": {"claude": "ready", "codex": "ready"}})
        store.register_node({**base, "agents": {"claude": "ready"}})

        assert store.get_node("sbx_alice")["agents"] == {"claude": "ready"}


def test_deleting_a_node_removes_its_agent_rows() -> None:
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "status": "ready",
                "agents": {"claude": "ready"},
                "createdAt": "2026-07-30T00:00:00.000Z",
                "updatedAt": "2026-07-30T00:00:00.000Z",
            }
        )

        store.delete_node("sbx_alice")

        with store.engine.begin() as conn:
            remaining = conn.execute(select(store.node_agents)).mappings().all()
        assert remaining == []


def node_agent_write_counter(store) -> list[str]:
    """Record every INSERT/DELETE aimed at daemon_node_agents."""
    writes: list[str] = []

    @event.listens_for(store.engine, "before_cursor_execute")
    def _record(conn, cursor, statement, parameters, context, executemany):
        collapsed = " ".join(statement.split()).upper()
        if "DAEMON_NODE_AGENTS" in collapsed and collapsed.startswith(
            ("INSERT", "DELETE")
        ):
            writes.append(collapsed.split()[0])

    return writes


def test_heartbeats_do_not_rewrite_unchanged_agent_rows() -> None:
    """`mark_node_seen` runs several times per second per node. It must not churn
    the child table when the node reports the same agents as last time."""
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "status": "ready",
                "agents": {"claude": "ready", "codex": "ready"},
                "agentDetails": {"claude": {"adapter": "cli"}},
                "createdAt": "2026-07-30T00:00:00.000Z",
                "updatedAt": "2026-07-30T00:00:00.000Z",
            }
        )

        writes = node_agent_write_counter(store)
        for _ in range(5):
            store.mark_node_seen("sbx_alice", {"status": "ready"})

        assert writes == []
        assert store.get_node("sbx_alice")["agents"] == {
            "claude": "ready",
            "codex": "ready",
        }


def test_heartbeat_that_changes_agents_does_rewrite() -> None:
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "status": "ready",
                "agents": {"claude": "ready"},
                "createdAt": "2026-07-30T00:00:00.000Z",
                "updatedAt": "2026-07-30T00:00:00.000Z",
            }
        )

        writes = node_agent_write_counter(store)
        store.mark_node_seen("sbx_alice", {"agents": {"claude": "missing"}})

        assert writes == ["DELETE", "INSERT"]
        assert store.get_node("sbx_alice")["agents"] == {"claude": "missing"}


def test_repeat_registrations_do_not_grow_the_event_log() -> None:
    """Daemons re-register on a heartbeat (every 5 minutes by default), and node
    events are deliberately never pruned. Appending one per heartbeat grows
    daemon_events without bound and adds nothing: the only consumer,
    `_managed_runtime_identity_map`, folds them into a dict where repeats of an
    unchanged payload are discarded."""
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        payload = {
            "id": "sbx_alice",
            "userId": "alice",
            "status": "ready",
            "agents": {"claude": "ready"},
            "nodeTokenHash": "sha256:hash",
            "createdAt": "2026-07-30T00:00:00.000Z",
            "updatedAt": "2026-07-30T00:00:00.000Z",
        }
        for beat in range(5):
            store.register_node(
                {
                    **payload,
                    "lastSeenAt": f"2026-07-30T00:0{beat}:00.000Z",
                    "agentDetails": {"claude": {"subscriptionUsage": {
                        "checkedAt": f"2026-07-30T00:0{beat}:00.000Z",
                        "windows": [{"minutes": 300, "usedPercent": beat}],
                    }}},
                }
            )

        events = stored_daemon_event_types(store)

        assert events.count("daemon.node.registered") == 1
        node = store.get_node("sbx_alice")
        assert node is not None
        assert node["agentDetails"]["claude"]["subscriptionUsage"]["windows"][0]["usedPercent"] == 4


def test_a_materially_changed_registration_is_still_recorded() -> None:
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        payload = {
            "id": "sbx_alice",
            "status": "ready",
            "agents": {"claude": "ready"},
            "createdAt": "2026-07-30T00:00:00.000Z",
            "updatedAt": "2026-07-30T00:00:00.000Z",
        }
        store.register_node(dict(payload))
        store.register_node(
            {**payload, "agents": {"claude": "ready", "codex": "ready"}}
        )
        store.register_node({**payload, "userId": "alice"})

        events = stored_daemon_event_types(store)

        assert events.count("daemon.node.registered") == 3


def test_managed_runtime_identity_survives_deduplicated_registrations() -> None:
    """The event log is the only record of a node incarnation once `delete_node`
    hard-deletes the row, so deduplicating must not lose the managed linkage."""
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        payload = {
            "id": "runtime_alice",
            "managedNodeId": "computer_alice",
            "status": "ready",
            "agents": {"claude": "ready"},
            "createdAt": "2026-07-30T00:00:00.000Z",
            "updatedAt": "2026-07-30T00:00:00.000Z",
        }
        for _ in range(4):
            store.register_node(dict(payload))
        store.delete_node("runtime_alice")

        assert store.historical_managed_node_id("runtime_alice") == "computer_alice"


def test_dead_heartbeat_events_are_prunable() -> None:
    """`daemon.node.seen` was emitted per heartbeat by a since-removed path and
    nothing reads it, but it fell outside the prunable prefix, so it accumulated
    permanently. It must age out on the retention cutoff."""
    with TemporaryDirectory() as root:
        store = database_daemon_store(root)
        store.register_node(
            {
                "id": "sbx_alice",
                "status": "ready",
                "agents": {"claude": "ready"},
                "createdAt": "2026-07-30T00:00:00.000Z",
                "updatedAt": "2026-07-30T00:00:00.000Z",
            }
        )
        store.append_daemon_event(
            {
                "id": new_database_id(),
                "type": "daemon.node.seen",
                "nodeId": "sbx_alice",
                "timestamp": "2026-07-30T00:00:00.000Z",
            }
        )

        store.prune_terminal_records(retention_seconds=0, per_node_limit=0)

        remaining = stored_daemon_event_types(store)
        assert "daemon.node.seen" not in remaining
        # The registration record is what survives a hard node delete, so it stays.
        assert "daemon.node.registered" in remaining


def _machine_registry(root: str) -> DaemonNodeRegistry:
    return DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))


def _machine_payload(**overrides: Any) -> dict[str, Any]:
    return {
        "sandboxId": "node-1",
        "userId": "alice",
        "token": "node_token",
        "workspacePath": "/workspace/alice",
        "workspaceId": "machine-a",
        "protocolVersion": 1,
        "supportedAgents": ["claude"],
        "capabilities": ["workspace-scope", "thread-workspaces"],
        "status": "ready",
        **overrides,
    }


def test_same_user_and_machine_supersedes_across_workspace_paths() -> None:
    with TemporaryDirectory() as root:
        registry = _machine_registry(root)
        registry.register(_machine_payload(sandboxId="node-old", workspacePath="/one"))
        registry.register(_machine_payload(sandboxId="node-new", workspacePath="/two"))
        assert registry.get("node-old")["retiredAt"]
        assert not registry.get("node-new").get("retiredAt")


def test_two_users_on_one_machine_do_not_supersede_each_other() -> None:
    with TemporaryDirectory() as root:
        registry = _machine_registry(root)
        registry.register(
            _machine_payload(sandboxId="node-alice", userId="alice")
        )
        registry.register(_machine_payload(sandboxId="node-bob", userId="bob"))
        assert not registry.get("node-alice").get("retiredAt")
        assert not registry.get("node-bob").get("retiredAt")


def test_wip_admission_allows_delivery_when_another_task_enters_review(monkeypatch):
    monkeypatch.setenv('RELAY_TASK_WIP_LIMIT', '1')

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, max_concurrent_runs=2)
            backend = ServerDaemonNodeBackend(registry)
            first = tasks.create_task({'title': 'First', 'acceptancePolicy': 'human'})
            second = tasks.create_task({'title': 'Second'})
            command = await _run_task_round(registry, backend, first['id'])
            with pytest.raises(ValueError, match='task_wip_limit'):
                await _run_task_round(registry, backend, second['id'])
            assert registry.take_commands('sbx_alice', 'node_token') == []
            assert not registry.daemon_store.active_run_request_for_task(second['id'])
            assert 'startedAt' not in tasks.get_task(second['id'])
            assert all(
                session['status'] != 'running' or session['id'] == command['sessionId']
                for session in sessions.list_sessions()
            )
            registry.handle_event('sbx_alice', {
                'type': 'run.completed', 'commandId': command['id'],
                'sessionId': command['sessionId'], 'runId': command['runId'],
                'agent': 'codex', 'exitCode': 0,
                'roundResult': {'status': 'done', 'note': 'Ready for acceptance'},
            }, 'node_token')
            assert tasks.get_task(first['id'])['status'] == 'review'
            assert (await _run_task_round(registry, backend, second['id']))['agent'] == 'codex'

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_finalization_retries_are_bounded_and_preserve_terminal_evidence(store_factory, monkeypatch):
    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Recover finalization"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            event = {"type": "run.completed", "commandId": command["id"],
                     "sessionId": command["sessionId"], "runId": command["runId"],
                     "agent": "codex", "exitCode": 0, "leaseId": command["leaseId"]}
            registry.daemon_store.mark_command_completed("sbx_alice", event)
            attempts = []
            def broken(*args):
                attempts.append(True)
                raise RuntimeError("persistent storage failure")
            monkeypatch.setattr(registry, "_advance_run_request", broken)
            for _ in range(5):
                registry.reap_stale_runs()
                request = registry.daemon_store.run_request_for_command(command["id"])
                state = {**request["state"], "_relay_finalization_retry_at": "2000-01-01T00:00:00+00:00",
                         "_relay_terminal_claim_expires_at": "2000-01-01T00:00:00+00:00"}
                registry.daemon_store.update_run_request(request["id"], {"state": state})
            registry.reap_stale_runs()
            assert len(attempts) == 5
            request = registry.daemon_store.run_request_for_command(command["id"])
            assert request["state"]["_relay_recovery_required"] is True
            assert request["state"]["_relay_terminal_event"] == event
            assert registry.daemon_store.active_run_request_for_task(task["id"])
    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("delivered", [False, True])
def test_failed_session_closes_agent_projection_only_after_execution_is_settled(store_factory, delivered):
    from relay.execution.lifecycle import ExecutionLifecycleService

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, _tasks, registry = _round_result_registry(root, store_factory)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "reject capacity without orphaning the agent",
                "assignments": [{"agent": "codex"}],
            })
            request = registry.daemon_store.active_run_request_for_session_any_node(session["id"])
            command = registry.daemon_store.get_command(request["currentCommandId"])["command"]
            assert sessions.get_session(session["id"])["agentRuns"][-1]["status"] == "running"
            if delivered:
                [command] = registry.take_commands("sbx_alice", "node_token")
            outcome = "Agent placement is no longer eligible: Runtime node capacity is exhausted."
            SessionController(sessions).fail_session(session["id"], outcome)
            registry.reap_stale_runs()
            if delivered:
                assert sessions.get_session(session["id"])["agentRuns"][-1]["status"] == "running"
                assert registry.daemon_store.active_run_request_for_session_any_node(session["id"]) is not None
                registry.handle_event("sbx_alice", {
                    "type": "run.failed", "commandId": command["id"], "runId": command["runId"],
                    "sessionId": session["id"], "agent": command["agent"], "exitCode": 1,
                    "error": "process exited", "agentLog": "preserved output", "leaseId": command["leaseId"],
                }, "node_token")
            else:
                assert registry.take_commands("sbx_alice", "node_token") == []
            snapshot = sessions.get_session(session["id"])
            assert snapshot["status"] == "failed"
            assert snapshot["finalOutcome"] == outcome
            assert snapshot["agentRuns"][-1]["status"] != "running"
            if delivered:
                assert snapshot["agentRuns"][-1]["agentLog"] == "preserved output"
            assert ExecutionLifecycleService(registry, None).status(snapshot)["phase"] == "terminal"
            before = snapshot["events"]
            registry.reap_stale_runs()
            assert sessions.get_session(session["id"])["events"] == before

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_terminal_projection_recovery_survives_event_write_failure(store_factory, monkeypatch):
    from relay.core.daemon_records import TERMINAL_CLAIM_EXPIRES_STATE_KEY

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, _tasks, registry = _round_result_registry(root, store_factory)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "recover suppressed delivery after a write failure",
                "assignments": [{"agent": "codex"}],
            })
            request = registry.daemon_store.active_run_request_for_session_any_node(session["id"])
            SessionController(sessions).fail_session(session["id"], "capacity rejected")
            original_append = sessions.append_event
            def fail_completion(sid, event, **kwargs):
                if event["type"] == "agent.completed":
                    raise RuntimeError("completion storage unavailable")
                return original_append(sid, event, **kwargs)
            monkeypatch.setattr(sessions, "append_event", fail_completion)
            registry.reap_stale_runs()
            retained = registry.daemon_store.get_run_request(request["id"])
            assert retained["status"] == "finalizing"
            assert sessions.get_session(session["id"])["agentRuns"][-1]["status"] == "running"
            assert registry.take_commands("sbx_alice", "node_token") == []
            monkeypatch.setattr(sessions, "append_event", original_append)
            state = dict(retained["state"])
            state[TERMINAL_CLAIM_EXPIRES_STATE_KEY] = "2000-01-01T00:00:00Z"
            state["_relay_finalization_retry_at"] = "2000-01-01T00:00:00Z"
            registry.daemon_store.update_run_request(request["id"], {"state": state})
            registry.reap_stale_runs()
            assert registry.daemon_store.get_run_request(request["id"])["status"] == "failed"
            assert sessions.get_session(session["id"])["agentRuns"][-1]["status"] == "cancelled"
            assert sessions.get_session(session["id"])["finalOutcome"] == "capacity rejected"

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_capacity_wait_of_next_assignment_does_not_create_orphan(store_factory, monkeypatch):
    from relay.execution.lifecycle import ExecutionLifecycleService

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, _tasks, registry = _round_result_registry(root, store_factory)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "capacity changes between assignments",
                "assignments": [{"agent": "codex"}, {"agent": "codex"}],
            })
            [command] = registry.take_commands("sbx_alice", "node_token")
            for module in ("dispatch.delivery", "nodes.liveness"):
                monkeypatch.setattr(
                    f"relay.daemon_registry.{module}.node_accepts_run", lambda *args, **kwargs: False
                )
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": command["id"], "runId": command["runId"],
                "sessionId": session["id"], "agent": command["agent"], "exitCode": 0,
                "agentLog": "first assignment finished", "leaseId": command["leaseId"],
            }, "node_token")
            snapshot = sessions.get_session(session["id"])
            assert snapshot["status"] == "running"
            assert not snapshot.get("finalOutcome")
            assert len(snapshot["agentRuns"]) == 1
            assert snapshot["agentRuns"][0]["status"] == "completed"
            assert ExecutionLifecycleService(registry, None).status(snapshot)["phase"] == "queued"
            assert registry.take_commands("sbx_alice", "node_token") == []

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize(
    ("assignments", "broken"),
    [
        # The next member cannot be staged.
        ([{"agent": "codex"}, {"agent": "codex"}], "dispatch.preparation.compute_conversation_history"),
        # The finished member was last and the round cannot close.
        ([{"agent": "codex"}], "runs.completion.completion_blockers"),
    ],
)
def test_a_round_that_cannot_continue_after_a_turn_fails_visibly(
    store_factory, monkeypatch, assignments, broken
):
    """A turn finished, then starting the next member (or closing the round)
    raised. The terminal claim was already released, so the error used to go
    uncounted: the thread stayed `running` behind "preparing the next step"
    while the reaper retried forever. Now it is counted and, past the cap,
    fails the thread with the reason."""
    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, _tasks, registry = _round_result_registry(root, store_factory)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "hand off between members", "assignments": assignments,
            })
            [command] = registry.take_commands("sbx_alice", "node_token")

            def explode(*_args, **_kwargs):
                raise RuntimeError("next step exploded")

            monkeypatch.setattr(f"relay.daemon_registry.{broken}", explode)
            with pytest.raises(RuntimeError, match="next step exploded"):
                registry.handle_event("sbx_alice", {
                    "type": "run.completed", "commandId": command["id"], "runId": command["runId"],
                    "sessionId": session["id"], "agent": command["agent"], "exitCode": 0,
                    "agentLog": "member finished", "leaseId": command["leaseId"],
                }, "node_token")

            [request] = registry.daemon_store.list_active_run_requests(session_ids={session["id"]})
            failure = request["state"]["_relay_follow_up_failure"]
            assert failure["attempts"] == 1
            assert "next step exploded" in failure["error"]
            assert sessions.get_session(session["id"])["status"] == "running"

            claim = getattr(registry.daemon_store, "claim_recovery_requests", None)
            if claim:
                # The database store leases each recovered request for 5s.
                monkeypatch.setattr(
                    registry.daemon_store, "claim_recovery_requests",
                    lambda **kwargs: claim(**{**kwargs, "lease_seconds": 0}),
                )
            # The first failure retries on the next pass; after that, backoff
            # holds passes off.
            registry.reap_stale_runs()
            request = registry.daemon_store.get_run_request(request["id"])
            assert request["state"]["_relay_follow_up_failure"]["attempts"] == 2
            registry.reap_stale_runs()
            request = registry.daemon_store.get_run_request(request["id"])
            assert request["state"]["_relay_follow_up_failure"]["attempts"] == 2

            monkeypatch.setattr(
                DaemonNodeRegistry, "_follow_up_backing_off", staticmethod(lambda _request: False)
            )
            for _ in range(10):
                registry.reap_stale_runs()

            snapshot = sessions.get_session(session["id"])
            assert snapshot["status"] == "failed"
            assert "could not continue" in snapshot["finalOutcome"]
            assert "next step exploded" in snapshot["finalOutcome"]
            assert registry.daemon_store.get_run_request(request["id"])["status"] == "failed"

    asyncio.run(run_flow())


def test_late_output_from_completed_lease_is_recovered_without_reactivating_run() -> None:
    async def flow() -> None:
        with TemporaryDirectory() as root:
            sessions = make_session_store(root)
            daemons = make_daemon_store(root)
            registry = DaemonNodeRegistry(sessions, daemons)
            registry.register({"sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
                               "workspacePath": "/workspace/alice", "protocolVersion": 2,
                               "supportedAgents": ["codex"], "capabilities": ["workspace-scope", "thread-workspaces"], "status": "ready"})
            await ServerDaemonNodeBackend(registry).run("sbx_alice", {"taskGoal": "recover output", "assignments": [{"agent": "codex"}]})
            [command] = registry.take_commands("sbx_alice", "node_token")
            identity = {"commandId": command["id"], "sessionId": command["sessionId"],
                        "runId": command["runId"], "agent": "codex", "leaseId": command["leaseId"]}
            registry.handle_event("sbx_alice", {**identity, "type": "run.failed", "error": "connection lost", "exitCode": 1}, "node_token")
            event = {**identity, "type": "run.output.batch", "replayed": True, "entries": [{"stream": "stdout", "text": "recovered output", "sequence": 0}]}
            registry.handle_event("sbx_alice", event, "node_token")
            registry.handle_event("sbx_alice", event, "node_token")
            outputs = [e for e in sessions.get_session(command["sessionId"])["events"] if e["type"] == "agent.output.batch"]
            assert len(outputs) == 1
            assert outputs[0]["entries"][0]["text"] == "recovered output"
            assert daemons.get_command(command["id"])["status"] == "failed"
            with pytest.raises(PermissionError):
                registry.handle_event("sbx_alice", {**event, "leaseId": "wrong-lease"}, "node_token")
    asyncio.run(flow())


def _lapse_dispatch(registry: Any, command: dict[str, Any], monkeypatch: Any, *, long_ago: bool) -> None:
    """Expire a delivered run.start's lease as if no daemon had renewed it.

    Stores never write a lease in the past, so "long ago" shrinks the grace a
    lapsed lease must outlast instead of backdating the lease.
    """
    registry.daemon_store.renew_command_leases(
        "sbx_alice", [(command["id"], command["leaseId"])], lease_seconds=0
    )
    time.sleep(0.005)
    if long_ago:
        monkeypatch.setattr("relay.daemon_registry.config.LOST_DISPATCH_GRACE_SECONDS", 0)


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reaper_settles_a_stopped_run_whose_start_never_reached_the_daemon(store_factory, monkeypatch):
    """A lost poll response leaves run.start dispatched but executing nowhere.

    run.start is never redelivered, and a daemon that never received it never
    acknowledges the stop, so without settlement the run holds the node's only
    slot forever and every agent on it reports capacity_exhausted.
    """
    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Lost dispatch"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            request = registry.daemon_store.run_request_for_command(command["id"])
            registry.daemon_store.request_run_stop(request["id"], command["id"], "human cancelled")
            SessionController(sessions).cancel_session(command["sessionId"], "human cancelled")
            _lapse_dispatch(registry, command, monkeypatch, long_ago=True)

            registry.reap_stale_runs()

            assert registry.daemon_store.get_command(command["id"])["status"] == "cancelled"
            assert registry.daemon_store.list_active_runs("sbx_alice") == []
            assert registry.daemon_store.active_run_request_for_task(task["id"]) is None
            assert sessions.get_session(command["sessionId"])["status"] == "cancelled"

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reaper_fails_a_live_run_whose_start_never_reached_the_daemon(store_factory, monkeypatch):
    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Lost dispatch"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            _lapse_dispatch(registry, command, monkeypatch, long_ago=True)

            registry.reap_stale_runs()

            assert registry.daemon_store.get_command(command["id"])["status"] == "failed"
            assert registry.daemon_store.list_active_runs("sbx_alice") == []
            assert registry.daemon_store.active_run_request_for_task(task["id"]) is None

    asyncio.run(run_flow())


@pytest.mark.parametrize("lapse", ["recent", "node_offline"])
def test_reaper_keeps_a_lapsed_dispatch_without_evidence_the_daemon_dropped_it(lapse, monkeypatch):
    """Exit evidence is a live daemon that stopped renewing, not an old lease.

    A lease only just past expiry may still be renewed by the next heartbeat,
    and an offline node cannot renew anything, so neither case proves the run
    is not executing; the reservation stays until the daemon answers.
    """
    async def run_flow():
        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root)
            task = tasks.create_task({"title": "Not lost yet"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            if lapse == "recent":
                _lapse_dispatch(registry, command, monkeypatch, long_ago=False)
            else:
                _lapse_dispatch(registry, command, monkeypatch, long_ago=True)
                monkeypatch.setattr(registry, "_liveness", lambda _sandbox: {"online": False, "stale": True})

            registry.reap_stale_runs()

            assert registry.daemon_store.get_command(command["id"])["status"] == "dispatched"
            assert len(registry.daemon_store.list_active_runs("sbx_alice")) == 1

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_reaper_never_relabels_a_run_that_executed_as_lost(store_factory, monkeypatch):
    """A finished run whose terminal event is still retrying stops renewing.

    The daemon drops a run from lease renewal once its result is queued for
    delivery, so a slow /events endpoint leaves a lapsed lease on a live node.
    That run showed it executed; settling it would replace its real result
    with "never started" and the late run.completed would then be dropped.
    """
    async def run_flow():
        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Result still in flight"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            registry.handle_event("sbx_alice", {
                "type": "run.executing", "commandId": command["id"], "leaseId": command["leaseId"],
                "sessionId": command["sessionId"], "runId": command["runId"], "agent": "codex",
            }, "node_token")
            _lapse_dispatch(registry, command, monkeypatch, long_ago=True)

            registry.reap_stale_runs()

            assert registry.daemon_store.get_command(command["id"])["status"] == "dispatched"
            assert len(registry.daemon_store.list_active_runs("sbx_alice")) == 1

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_a_restarted_daemon_reporting_a_journaled_run_marks_it_interrupted(store_factory, monkeypatch):
    """A daemon that crashed mid-run comes back knowing it will not resume the
    run. Saying so turns a silent, indefinite reservation into one a person
    can see and release, and keeps the reaper from calling it never-received."""
    from relay.execution.lifecycle import ExecutionLifecycleService

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Interrupted"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])

            acknowledged = registry.account_journaled_commands("sbx_alice", [command["id"]])

            assert acknowledged == [command["id"]]
            request = registry.daemon_store.run_request_for_command(command["id"])
            assert request["state"].get("_relay_execution_interrupted_at")
            status = ExecutionLifecycleService(registry, None).status(sessions.get_session(command["sessionId"]))
            assert status["phase"] == "recovery_required"
            assert status["blockingReason"] == "execution_interrupted"
            assert status["canReportGone"] is True

            _lapse_dispatch(registry, command, monkeypatch, long_ago=True)
            registry.reap_stale_runs()
            assert registry.daemon_store.get_command(command["id"])["status"] == "dispatched"

    asyncio.run(run_flow())


def test_journal_report_acknowledges_settled_or_unknown_runs_and_ignores_other_nodes():
    async def run_flow():
        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root)
            registry.register({
                "sandboxId": "sbx_bob", "userId": "bob", "token": "bob_token",
                "workspacePath": "/workspace/bob", "protocolVersion": 1,
                "supportedAgents": ["codex"], "status": "ready",
            })
            task = tasks.create_task({"title": "Settled"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            registry.handle_event("sbx_alice", {
                "type": "run.failed", "commandId": command["id"], "leaseId": command["leaseId"],
                "sessionId": command["sessionId"], "runId": command["runId"], "agent": "codex",
                "error": "boom", "exitCode": 1,
            }, "node_token")
            other = await _run_task_round(registry, ServerDaemonNodeBackend(registry), tasks.create_task({"title": "Live"})["id"])

            assert registry.account_journaled_commands("sbx_alice", [command["id"], "cmd_unknown"]) == [command["id"], "cmd_unknown"]
            # Another node cannot mark this node's run interrupted, but it may
            # forget the record: nothing it reports about that run is acted on.
            assert registry.account_journaled_commands("sbx_bob", [other["id"]]) == [other["id"]]
            request = registry.daemon_store.run_request_for_command(other["id"])
            assert not request["state"].get("_relay_execution_interrupted_at")

    asyncio.run(run_flow())


@pytest.mark.parametrize("reports_journal", [True, False])
def test_lost_dispatch_says_never_received_only_when_the_daemon_could_have_said_otherwise(reports_journal, monkeypatch):
    async def run_flow():
        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root)
            if reports_journal:
                registry.register({
                    "sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
                    "workspacePath": "/workspace/alice", "protocolVersion": 1,
                    "supportedAgents": ["codex"], "status": "ready",
                    "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", "round-result",
                                     "execution-journal-report"],
                })
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), tasks.create_task({"title": "Lost"})["id"])
            _lapse_dispatch(registry, command, monkeypatch, long_ago=True)

            registry.reap_stale_runs()

            error = registry.daemon_store.get_command(command["id"])["error"]
            if reports_journal:
                assert error == "The run never started: its computer did not receive it."
            else:
                assert error == "The computer stopped responding before the run reported progress."

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_a_daemon_that_cannot_confirm_exit_makes_the_run_reportable(store_factory):
    """A run whose process exit the daemon can no longer verify used to look
    live for as long as the daemon kept renewing its lease. Saying so lets a
    person see it and report it gone, and the heartbeat then tells the daemon
    that run is settled so it can give the slot back."""
    from relay.execution.lifecycle import ExecutionLifecycleService

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), tasks.create_task({"title": "Wedged"})["id"])
            identity = {"commandId": command["id"], "leaseId": command["leaseId"],
                        "sessionId": command["sessionId"], "runId": command["runId"], "agent": "codex"}

            registry.handle_event("sbx_alice", {"type": "run.exit_unconfirmed", **identity}, "node_token")

            lifecycle = ExecutionLifecycleService(registry, None)
            status = lifecycle.status(sessions.get_session(command["sessionId"]))
            assert status["phase"] == "recovery_required"
            assert status["blockingReason"] == "termination_unconfirmed"
            assert status["canReportGone"] is True
            leases = [(command["id"], command["leaseId"])]
            assert registry.heartbeat("sbx_alice", "node_token", leases)["settledCommandIds"] == []

            lifecycle.reconcile(command["sessionId"], "alice")

            assert registry.heartbeat("sbx_alice", "node_token", leases)["settledCommandIds"] == [command["id"]]

    asyncio.run(run_flow())


def test_run_completed_keeps_the_output_truncated_flag():
    from relay.api.computers.daemon_events import daemon_node_event

    base = {"type": "run.completed", "commandId": "c", "sessionId": "s", "runId": "r",
            "agent": "codex", "exitCode": 0, "agentLog": ""}
    assert daemon_node_event({**base, "outputTruncated": True})["outputTruncated"] is True
    assert "outputTruncated" not in daemon_node_event(base)


def test_a_completed_run_remembers_its_output_was_truncated():
    async def flow() -> None:
        with TemporaryDirectory() as root:
            sessions = make_session_store(root)
            registry = DaemonNodeRegistry(sessions, make_daemon_store(root))
            registry.register({"sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
                               "workspacePath": "/workspace/alice", "protocolVersion": 2,
                               "supportedAgents": ["codex"], "capabilities": ["workspace-scope", "thread-workspaces"], "status": "ready"})
            await ServerDaemonNodeBackend(registry).run("sbx_alice", {"taskGoal": "verbose", "assignments": [{"agent": "codex"}]})
            [command] = registry.take_commands("sbx_alice", "node_token")
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": command["id"], "runId": command["runId"],
                "sessionId": command["sessionId"], "agent": "codex", "exitCode": 0,
                "agentLog": "done", "leaseId": command["leaseId"], "outputTruncated": True,
            }, "node_token")
            [run] = sessions.get_session(command["sessionId"])["agentRuns"]
            assert run["status"] == "completed"
            assert run["outputTruncated"] is True
    asyncio.run(flow())


SESSION_ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"


def _resume_registry(root: str, capabilities: list[str]) -> tuple[Any, Any]:
    sessions = make_session_store(root)
    registry = DaemonNodeRegistry(sessions, make_daemon_store(root))
    registry.register({"sandboxId": "sbx_alice", "userId": "alice", "token": "node_token",
                       "workspacePath": "/workspace/alice", "protocolVersion": 2,
                       "supportedAgents": ["claude"], "capabilities": ["workspace-scope", "thread-workspaces", *capabilities],
                       "status": "ready"})
    return sessions, registry


def _finish(registry: Any, command: dict[str, Any], **fields: Any) -> None:
    registry.handle_event("sbx_alice", {
        "type": "run.cancelled", "commandId": command["id"], "runId": command["runId"],
        "sessionId": command["sessionId"], "agent": "claude", "leaseId": command["leaseId"],
        "reason": "lease expired", **fields,
    }, "node_token")


def test_a_run_remembers_the_runtime_conversation_it_ran_in():
    async def flow() -> None:
        with TemporaryDirectory() as root:
            sessions, registry = _resume_registry(root, ["agent-resume"])
            await ServerDaemonNodeBackend(registry).run("sbx_alice", {"taskGoal": "work", "assignments": [{"agent": "claude"}]})
            [command] = registry.take_commands("sbx_alice", "node_token")
            _finish(registry, command, runtimeSessionId=SESSION_ID)
            [run] = sessions.get_session(command["sessionId"])["agentRuns"]
            assert run["runtimeSessionId"] == SESSION_ID
    asyncio.run(flow())


def test_a_malformed_runtime_session_id_is_dropped():
    from relay.api.computers.daemon_events import daemon_node_event

    event = daemon_node_event({"type": "run.cancelled", "commandId": "c", "sessionId": "s", "runId": "r",
                               "agent": "claude", "runtimeSessionId": "x; rm -rf /"})
    assert "runtimeSessionId" not in event


@pytest.mark.parametrize("capable", [True, False])
def test_resuming_a_rerun_hands_the_agent_its_conversation_back(capable):
    async def flow() -> None:
        with TemporaryDirectory() as root:
            sessions, registry = _resume_registry(root, ["agent-resume"] if capable else [])
            backend = ServerDaemonNodeBackend(registry)
            await backend.run("sbx_alice", {"taskGoal": "work", "assignments": [{"agent": "claude"}]})
            [first] = registry.take_commands("sbx_alice", "node_token")
            _finish(registry, first, runtimeSessionId=SESSION_ID)

            await backend.run("sbx_alice", {"sessionId": first["sessionId"], "taskGoal": "work",
                                            "assignments": [{"agent": "claude", "resumeRun": True}]})
            [second] = registry.take_commands("sbx_alice", "node_token")

            state = second["state"]
            if capable:
                assert state["resume_session_id"] == SESSION_ID
            else:
                # An older daemon cannot resume; the rerun simply starts fresh.
                assert "resume_session_id" not in state
    asyncio.run(flow())


def test_only_a_rerun_decision_can_ask_to_resume():
    from relay.collaboration.request import _validated_decision

    target = {"executorKind": "claude", "agentId": "agent_1"}
    assert _validated_decision({"kind": "rerun", "resume": True}, target)["resume"] is True
    assert "resume" not in _validated_decision({"kind": "rerun"}, target)
    assert "resume" not in _validated_decision({"kind": "handoff", "resume": True}, target)


def _report_blocked(registry: Any, command: dict[str, Any], **event: Any) -> None:
    registry.handle_event(
        "sbx_alice",
        {
            "type": "run.completed",
            "commandId": command["id"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": "codex",
            "agentLog": "asked",
            **event,
        },
        "node_token",
    )


def test_a_question_survives_the_cli_exiting_badly_after_asking() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, task_store, registry = _round_result_registry(root)
            task = task_store.create_task({"title": "Deploy"})
            command = await _run_task_round(
                registry, ServerDaemonNodeBackend(registry), task["id"]
            )
            _report_blocked(registry, command, exitCode=1, roundResult={
                "status": "blocked", "note": "Which region?", "options": ["eu", "us"],
            })

            # The agent finished its turn by asking; the exit code that followed
            # is noise, and dropping the question would strand the task.
            waiting = task_store.get_task(task["id"])
            assert waiting["status"] == "waiting_for_human"
            assert waiting["waitingRequest"]["inputQuestion"] == "Which region?"
            assert waiting["waitingRequest"]["inputOptions"] == ["eu", "us"]
            session = sessions.get_session(command["sessionId"])
            assert session["status"] == "completed"
            [completed] = [
                event for event in session["events"] if event["type"] == "agent.completed"
            ]
            # The run's own record keeps the truth about how the CLI exited.
            assert completed["exitCode"] == 1
            # A handled question must not trigger execution-failure automations.
            transitions = [event["status"] for event in waiting["events"] if event["type"] == "task.status"]
            assert "blocked" not in transitions

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("terminal_type", ["run.cancelled", "run.completed"])
def test_stop_keeps_its_actor_across_registry_restart(store_factory, terminal_type) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Stop audit"})
            backend = ServerDaemonNodeBackend(registry)
            command = await _run_task_round(registry, backend, task["id"])
            backend.cancel_run("sbx_alice", command["sessionId"], "Stop", actor_user_id="alice")
            registry.cancel_active_run("sbx_alice", command["sessionId"], "Stop again", actor_user_id="other")
            # Finalization may happen on another backend instance.
            registry = DaemonNodeRegistry(sessions, registry.daemon_store, task_store=tasks)
            registry.handle_event("sbx_alice", {
                "type": terminal_type, "commandId": command["id"],
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": "codex", "reason": "Stop",
                "exitCode": 0,
            }, "node_token")
            decision = sessions.get_session(command["sessionId"])["decisions"][-1]
            assert decision["actorUserId"] == "alice"
    asyncio.run(run_flow())


def test_a_bad_exit_without_a_question_still_fails() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, task_store, registry = _round_result_registry(root)
            task = task_store.create_task({"title": "Deploy"})
            command = await _run_task_round(
                registry, ServerDaemonNodeBackend(registry), task["id"]
            )
            _report_blocked(registry, command, exitCode=1, roundResult={"status": "done"})

            assert sessions.get_session(command["sessionId"])["status"] == "failed"

    asyncio.run(run_flow())


def test_a_lone_offered_answer_still_reaches_the_human() -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            task = task_store.create_task({"title": "Deploy"})
            command = await _run_task_round(
                registry, ServerDaemonNodeBackend(registry), task["id"]
            )
            _report_blocked(registry, command, exitCode=0, roundResult={
                "status": "blocked", "options": ["Deploy to prod"],
            })

            waiting = task_store.get_task(task["id"])
            assert waiting["status"] == "waiting_for_human"
            # One option is not a choice, but it is what the agent wanted to ask.
            assert "Deploy to prod" in waiting["waitingRequest"]["inputQuestion"]
            assert "inputOptions" not in waiting["waitingRequest"]

    asyncio.run(run_flow())


@pytest.mark.parametrize("acceptance,expected", [("automatic", "done"), ("human", "review")])
@pytest.mark.parametrize("extra", [
    {"roundResultRejected": {"reason": "run_id_mismatch"}},
    {"roundResult": {"runId": "stale", "status": "blocked", "note": "Approve?"}},
    {"roundResultRejected": {"reason": "malformed"}},
])
def test_rejected_optional_result_is_diagnostic_only(tmp_path, acceptance, expected, extra):
    sessions, _, registry = _pipeline_registry(str(tmp_path), work_results=True)
    task = registry.task_store.create_task({"title": "Daily news", "acceptancePolicy": acceptance})
    command = asyncio.run(_run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"]))
    _start_run(registry, command)
    _complete_round_turn(registry, command, nextSteps=["Translate", "Check layout"], **extra)

    closed = registry.task_store.get_task(task["id"])
    assert closed["status"] == expected
    assert not closed.get("waitingRequest") and not closed.get("lastRoundResult")
    assert any("was rejected" in item["message"] for item in closed["activity"])
    session = sessions.get_session(command["sessionId"])
    assert session["workOutcome"] == ("unverified" if expected == "done" else "needs_review")
    assert session["nextSteps"] == ["Translate", "Check layout"]
    assert registry.take_commands("sbx_alice", "node_token") == []


@pytest.mark.parametrize("acceptance,expected", [("automatic", "done"), ("human", "review")])
@pytest.mark.parametrize("steps", [["Translate"], []])
def test_automation_finishes_with_pending_stream_output(tmp_path, acceptance, expected, steps):
    sessions, _, registry = _pipeline_registry(str(tmp_path), work_results=True)
    tasks = registry.task_store
    routine = tasks.create_task({
        "title": "Daily news", "acceptancePolicy": acceptance, "isRoutine": True,
        "routineState": "active", "assignedAgent": "codex", "assignedAgentId": "agent_test",
    })
    task = tasks.create_triggered_occurrence(
        routine["id"], run_date="2027-01-01", trigger_kind="schedule", depth=0, context="",
    )
    command = asyncio.run(_run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"]))
    _start_run(registry, command)
    _complete_round_turn(registry, command, outputTruncated=True, nextSteps=steps)

    closed = tasks.get_task(task["id"])
    assert closed["status"] == expected
    assert not closed.get("waitingRequest")
    session = sessions.get_session(command["sessionId"])
    assert session.get("nextSteps", []) == steps
    assert session["workOutcome"] == ("unverified" if expected == "done" else "needs_review")
    assert session["agentRuns"][0]["outputTruncated"] is True


@pytest.mark.parametrize("status,expected", [("continue", "assigned"), ("blocked", "waiting_for_human")])
@pytest.mark.parametrize("pending", [False, True])
def test_direct_task_decision_survives_invalid_optional_evidence(tmp_path, status, expected, pending):
    _, _, registry = _pipeline_registry(str(tmp_path), work_results=True)
    task = registry.task_store.create_task({"title": "Daily news"})
    command = asyncio.run(_run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"]))
    _start_run(registry, command)
    _complete_round_turn(registry, command, outputTruncated=pending, roundResult={
        "status": status, "note": "Check sources", "runId": command["runId"],
        "work": {"status": status, "evidence": 42},
    }, nextSteps=["Translate"])
    assert registry.task_store.get_task(task["id"])["status"] == expected


def test_pending_stream_does_not_replace_optional_report_diagnostic(tmp_path):
    _, tasks, registry = _round_result_registry(str(tmp_path))
    task = tasks.create_task({"title": "Daily news"})
    command = asyncio.run(_run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"]))
    _complete_round_turn(registry, command, outputTruncated=True, roundResultRejected={"reason": "malformed"})
    closed = tasks.get_task(task["id"])
    assert closed["status"] == "done"
    assert any("was rejected" in item["message"] for item in closed["activity"])


def test_a_retried_completion_repairs_a_missing_task_wait() -> None:
    async def run_flow() -> None:
        from relay.collaboration.policy import ROUND_RESULT_STATE_KEY

        with TemporaryDirectory() as root:
            sessions, task_store, registry = _round_result_registry(root)
            task = task_store.create_task({"title": "Deploy"})
            command = await _run_task_round(
                registry, ServerDaemonNodeBackend(registry), task["id"]
            )
            request = registry.daemon_store.run_request_for_command(command["id"])
            request = registry.daemon_store.update_run_request(request["id"], {
                "state": {
                    **(request.get("state") or {}),
                    ROUND_RESULT_STATE_KEY: {"status": "blocked", "note": "Which region?"},
                },
            })
            # A file store persisted the thread's completion, then crashed
            # before the task write: the session is closed, the task is not parked.
            SessionController(sessions).complete_session(
                command["sessionId"], "The round reported it is blocked. Which region?",
                task_status="waiting_for_human", work_outcome="blocked",
                input_request={"inputQuestion": "Which region?", "inputOptions": [], "inputNotes": []},
            )
            assert task_store.get_task(task["id"])["status"] != "waiting_for_human"

            registry._complete_run_request(request, "Codex completed.")

            repaired = task_store.get_task(task["id"])
            assert repaired["status"] == "waiting_for_human"
            assert repaired["waitingSessionId"] == command["sessionId"]
            completions = [
                event for event in sessions.get_session(command["sessionId"])["events"]
                if event["type"] == "session.completed"
            ]
            assert len(completions) == 1

    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("human_accepted", [False, True])
def test_recovery_repairs_a_partially_written_completion(store_factory, human_accepted, monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Deploy"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            with monkeypatch.context() as patched:
                def fail_write(*_args, **_kwargs):
                    raise RuntimeError("task write unavailable")
                patched.setattr(SessionController, "_update_task_status", fail_write)
                # Commit the thread on its own so the failed task write leaves
                # a partial completion for recovery to repair.
                patched.setattr(SessionController, "_transaction", lambda _self: nullcontext())
                with pytest.raises(RuntimeError, match="task write unavailable"):
                    _report_blocked(registry, command, exitCode=0, roundResult={
                        "status": "blocked", "note": "Which region?",
                    })
            assert sessions.get_session(command["sessionId"])["status"] == "completed"
            if human_accepted:
                SessionController(sessions, task_store=tasks, task_id=task["id"]).complete_session(
                    command["sessionId"], "Accepted by the human.", accepted_by_human=True,
                )
            registry.reap_stale_runs()
            repaired = tasks.get_task(task["id"])
            if human_accepted:
                assert repaired["status"] == "done"
                assert sessions.get_session(command["sessionId"])["finalOutcome"] == "Accepted by the human."
            else:
                assert repaired["status"] == "waiting_for_human"
                assert repaired["waitingRequest"]["inputQuestion"] == "Which region?"
            assert len([event for event in sessions.get_session(command["sessionId"])["events"]
                        if event["type"] == "session.completed"]) == (2 if human_accepted else 1)
    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_recovery_counts_an_unfinished_round_only_once(store_factory, monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            _sessions, tasks, registry = _round_result_registry(root, store_factory)
            task = tasks.create_task({"title": "Deploy"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            with monkeypatch.context() as patched:
                def fail_write(*_args, **_kwargs):
                    raise RuntimeError("completion unavailable")
                patched.setattr(SessionController, "complete_session", fail_write)
                with pytest.raises(RuntimeError, match="completion unavailable"):
                    _report_blocked(registry, command, exitCode=0, roundResult={
                        "status": "continue", "note": "More work",
                    })
            assert tasks.get_task(task["id"])["roundCount"] == 1
            registry.reap_stale_runs()
            assert tasks.get_task(task["id"])["roundCount"] == 1
            assert len([event for event in tasks.get_task(task["id"])["events"]
                        if event["type"] == "task.round"]) == 1
    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
@pytest.mark.parametrize("broken", ["_ensure_agent_started_for_command", "publish_command"])
def test_staged_successor_recovery_has_a_failure_limit(store_factory, broken, monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, _tasks, registry = _round_result_registry(root, store_factory)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Handoff", "assignments": [{"agent": "codex"}, {"agent": "codex"}],
            })
            [command] = registry.take_commands("sbx_alice", "node_token")
            request_id = registry.daemon_store.run_request_for_command(command["id"])["id"]
            def fail_write(*_args, **_kwargs):
                raise RuntimeError("successor unavailable")
            monkeypatch.setattr(registry if broken.startswith("_") else registry.daemon_store, broken, fail_write)
            monkeypatch.setattr("relay.daemon_registry.config.DISPATCH_CLAIM_LEASE_SECONDS", 0)
            monkeypatch.setattr(DaemonNodeRegistry, "_follow_up_backing_off", staticmethod(lambda _request: False))
            claim = getattr(registry.daemon_store, "claim_recovery_requests", None)
            if claim:
                monkeypatch.setattr(registry.daemon_store, "claim_recovery_requests",
                                    lambda **kwargs: claim(**{**kwargs, "lease_seconds": 0}))
            with pytest.raises(RuntimeError, match="successor unavailable"):
                _report_blocked(registry, command, exitCode=0)
            for _ in range(8):
                registry.reap_stale_runs()
            assert sessions.get_session(session["id"])["status"] == "failed"
            assert not registry.daemon_store.list_active_run_requests(session_ids={session["id"]})
            assert registry.daemon_store.pending_command_for_run_request(
                request_id
            ) is None
    asyncio.run(run_flow())


@pytest.mark.parametrize("store_factory", DAEMON_STORE_FACTORIES)
def test_delivery_winning_a_failure_race_retains_the_execution(store_factory, monkeypatch) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            sessions, _tasks, registry = _round_result_registry(root, store_factory)
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Keep a delivered execution reserved", "assignments": [{"agent": "codex"}],
            })
            [request] = registry.daemon_store.list_active_run_requests(session_ids={session["id"]})
            mark_failed = registry.daemon_store.mark_command_failed
            def deliver_then_fail(node_id, event):
                [command] = registry.take_commands("sbx_alice", "node_token")
                assert command["id"] == event["commandId"]
                return mark_failed(node_id, event)
            monkeypatch.setattr(registry.daemon_store, "mark_command_failed", deliver_then_fail)
            registry._fail_run_request(request, "Could not publish")
            assert sessions.get_session(session["id"])["status"] == "running"
            assert registry.daemon_store.get_run_request(request["id"])["status"] == "running"
            assert registry.daemon_store.get_command(request["currentCommandId"])["status"] == "dispatched"
            assert len(registry.daemon_store.list_active_runs("sbx_alice")) == 1
    asyncio.run(run_flow())


def test_a_human_recovery_opens_a_fresh_continuation_budget() -> None:
    async def run_flow() -> None:
        from relay.collaboration.models import COLLABORATION_MANIFEST_STATE_KEY

        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            task = task_store.create_task({"title": "Deploy"})
            unfinished = {"status": "continue", "note": "more to do"}
            for _ in range(2):
                command = await _run_task_round(
                    registry, ServerDaemonNodeBackend(registry), task["id"]
                )
                _report_blocked(registry, command, exitCode=0, roundResult=unfinished)
            assert task_store.get_task(task["id"])["roundCount"] == 2

            command = await _run_task_round(
                registry, ServerDaemonNodeBackend(registry), task["id"]
            )
            request = registry.daemon_store.run_request_for_command(command["id"])
            registry.daemon_store.update_run_request(request["id"], {
                "state": {
                    **(request.get("state") or {}),
                    COLLABORATION_MANIFEST_STATE_KEY: {"source": "recovery"},
                },
            })
            _report_blocked(registry, command, exitCode=0, roundResult=unfinished)

            # A person's rerun is attended work, like an answer: it must not be
            # charged to the unattended budget it was run to get past.
            assert task_store.get_task(task["id"])["roundCount"] == 1

    asyncio.run(run_flow())


def test_a_wordless_blocked_verdict_is_still_the_agents_question() -> None:
    async def run_flow() -> None:
        from relay.collaboration.awaiting import task_awaiting

        with TemporaryDirectory() as root:
            _sessions, task_store, registry = _round_result_registry(root)
            task = task_store.create_task({"title": "Deploy"})
            command = await _run_task_round(
                registry, ServerDaemonNodeBackend(registry), task["id"]
            )
            request = registry.daemon_store.run_request_for_command(command["id"])
            _report_blocked(
                registry, command, exitCode=0,
                roundResult={"status": "blocked", "runId": command["runId"]},
            )

            waiting = task_store.get_task(task["id"])
            assert waiting["status"] == "waiting_for_human"
            # The id derives from the run, so a retried closeout asks the same.
            assert waiting["waitingRequest"] == {
                "questionId": f"q_{request['id']}", "kind": "question",
            }
            awaiting = task_awaiting(waiting)
            assert (awaiting["kind"], awaiting["text"]) == ("question", None)

    asyncio.run(run_flow())


# -- liveness versus listening for work -------------------------------------


def _register_listening_node(registry: DaemonNodeRegistry, node_id: str = "sbx_poll") -> None:
    registry.register(
        {
            "sandboxId": node_id,
            "userId": "alice",
            "token": "node_token",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", "thread-workspaces"],
            "status": "ready",
        },
        authorized_node_location="user-device",
    )


def test_node_that_never_polled_keeps_the_benefit_of_the_doubt() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        _register_listening_node(registry)

        [node] = registry.monitor_nodes()

        assert node["online"] is True
        assert node["dispatchable"] is True
        assert "lastPollAgeMs" not in node
        assert registry.is_dispatchable("sbx_poll") is True


def test_node_with_a_stale_poll_is_online_but_not_dispatchable() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        _register_listening_node(registry)
        registry.take_commands("sbx_poll", "node_token", renew_known_active=False)
        assert registry.monitor_nodes()[0]["dispatchable"] is True

        # The heartbeat keeps arriving while the command poll has gone quiet.
        stale_poll = {**registry.sandboxes["sbx_poll"], "lastPollAt": "2020-01-01T00:00:00.000Z"}
        registry.sandboxes["sbx_poll"] = stale_poll
        registry.daemon_store.register_node(stale_poll)
        registry.heartbeat("sbx_poll", "node_token")
        [node] = registry.monitor_nodes()

        assert node["online"] is True
        assert node["dispatchable"] is False
        assert node["lastPollAgeMs"] > registry.poll_freshness_ms
        assert registry.is_live("sbx_poll") is True
        assert registry.is_dispatchable("sbx_poll") is False
        # Listening is pinned on the durable row too, so every replica agrees.
        assert registry.daemon_store.get_node("sbx_poll")["lastPollAt"] == (
            "2020-01-01T00:00:00.000Z"
        )

        # The next poll makes it dispatchable again.
        registry.take_commands("sbx_poll", "node_token", renew_known_active=False)
        assert registry.monitor_nodes()[0]["dispatchable"] is True


def test_draining_heartbeat_stops_dispatch_but_keeps_the_node_online() -> None:
    with TemporaryDirectory() as root:
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        _register_listening_node(registry)
        registry.take_commands("sbx_poll", "node_token", renew_known_active=False)

        registry.heartbeat("sbx_poll", "node_token", state="draining")
        [node] = registry.monitor_nodes()

        assert node["online"] is True
        assert node["status"] == "ready"
        assert node["dispatchable"] is False
        # Written at once, not on the throttled heartbeat schedule.
        assert daemon_store.get_node("sbx_poll")["lastPollAt"] == "1970-01-01T00:00:00.000Z"

        # A replica that never saw the drain reads it from the store.
        other = DaemonNodeRegistry(make_session_store(root), daemon_store)
        assert other.is_dispatchable("sbx_poll") is False

        # The long poll the daemon hung up on may still reach the registry:
        # it must neither lease work into the void nor lift the drain.
        registry.enqueue("sbx_poll", {"id": "cmd_drained", "type": "runtime.refresh"})
        assert registry.take_commands("sbx_poll", "node_token", renew_known_active=False) == []
        assert registry.monitor_nodes()[0]["dispatchable"] is False
        assert daemon_store.queued_command_count("sbx_poll") == 1

        # Restarting the daemon (a fresh registration) puts the node back to work.
        _register_listening_node(registry)
        assert registry.sandboxes["sbx_poll"].get("lastPollAt") is None
        assert daemon_store.get_node("sbx_poll").get("lastPollAt") is None
        assert registry.monitor_nodes()[0]["dispatchable"] is True
        assert len(registry.take_commands("sbx_poll", "node_token", renew_known_active=False)) == 1


def test_poll_observation_reaches_the_store_despite_the_seen_throttle() -> None:
    """The long poll renews leases (a plain observation) right before it takes
    commands (the poll observation). The plain write must not starve the
    poll write, or another replica never sees the node listening."""
    with TemporaryDirectory() as root:
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        _register_listening_node(registry)

        registry.renew_active_command_leases("sbx_poll", "node_token", [])
        registry.take_commands("sbx_poll", "node_token", renew_known_active=False)

        # The row is what another replica reads.
        persisted = daemon_store.get_node("sbx_poll")
        assert persisted.get("lastPollAt") == registry.sandboxes["sbx_poll"]["lastPollAt"]


def test_stopped_heartbeat_takes_the_node_offline() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        _register_listening_node(registry)

        registry.heartbeat("sbx_poll", "node_token", state="stopped")
        [node] = registry.monitor_nodes()

        assert node["status"] == "stopped"
        assert node["online"] is False
        assert node["dispatchable"] is False


def test_heartbeat_rejects_an_unknown_state() -> None:
    with TemporaryDirectory() as root:
        registry = DaemonNodeRegistry(make_session_store(root), make_daemon_store(root))
        _register_listening_node(registry)
        with pytest.raises(ValueError, match="state"):
            registry.heartbeat("sbx_poll", "node_token", state="sleeping")


def test_registration_keeps_the_prior_poll_observation() -> None:
    """A daemon stuck re-registering after each failed poll must not look
    dispatchable again just because it registered."""
    with TemporaryDirectory() as root:
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        _register_listening_node(registry)
        registry.sandboxes["sbx_poll"] = {
            **registry.sandboxes["sbx_poll"],
            "lastPollAt": "2020-01-01T00:00:00.000Z",
        }
        daemon_store.mark_node_seen("sbx_poll", {"status": "ready"})
        daemon_store.register_node(
            {**registry.sandboxes["sbx_poll"], "lastPollAt": "2020-01-01T00:00:00.000Z"}
        )

        _register_listening_node(registry)

        assert registry.sandboxes["sbx_poll"]["lastPollAt"] == "2020-01-01T00:00:00.000Z"
        assert daemon_store.get_node("sbx_poll")["lastPollAt"] == "2020-01-01T00:00:00.000Z"
        assert registry.is_dispatchable("sbx_poll") is False


def test_fleet_liveness_refresh_reads_the_store_once_per_interval() -> None:
    """Every list route refreshes fleet liveness; only one of those per
    persist interval may scan the node table."""

    class CountingStore(DatabaseDaemonStore):
        def __init__(self, root: str):
            super().__init__(sqlite_url(root), create_schema=True)
            self.list_calls = 0

        def list_nodes(self):
            self.list_calls += 1
            return super().list_nodes()

    with TemporaryDirectory() as root:
        daemon_store = CountingStore(root)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        _register_listening_node(registry)
        daemon_store.list_calls = 0

        registry.monitor_nodes()
        registry.monitor_nodes()
        registry.list_ready()
        registry.find_by_user("alice")

        assert daemon_store.list_calls == 1

        # The next interval reads again.
        registry._last_fleet_liveness_refresh_at = 0.0
        registry.monitor_nodes()
        assert daemon_store.list_calls == 2


def test_replica_merge_compares_timestamps_by_instant_not_by_string() -> None:
    with TemporaryDirectory() as root:
        daemon_store = make_daemon_store(root)
        registry = DaemonNodeRegistry(make_session_store(root), daemon_store)
        _register_listening_node(registry)
        # Same instant, longer string: a lexical max would pick the wrong one
        # once the in-memory value is later but shorter.
        registry.sandboxes["sbx_poll"] = {
            **registry.sandboxes["sbx_poll"],
            "lastSeenAt": "2030-01-01T00:00:01Z",
        }
        daemon_store.mark_node_seen("sbx_poll", {"status": "ready"})
        registry._last_fleet_liveness_refresh_at = 0.0

        registry._refresh_persisted_liveness()

        assert registry.sandboxes["sbx_poll"]["lastSeenAt"] == "2030-01-01T00:00:01Z"


@pytest.mark.parametrize("settlement", ["reconcile", "late_ack"])
def test_unacknowledged_stop_logs_once_and_converges_to_recovery(monkeypatch, settlement):
    from loguru import logger
    from relay.execution.lifecycle import ExecutionLifecycleService

    async def run_flow():
        with TemporaryDirectory() as root:
            sessions, tasks, registry = _round_result_registry(root)
            task = tasks.create_task({"title": "Unacknowledged stop"})
            command = await _run_task_round(registry, ServerDaemonNodeBackend(registry), task["id"])
            request = registry.daemon_store.run_request_for_command(command["id"])
            registry.daemon_store.update_run_request(request["id"], {
                "currentStartedAt": "2020-01-01T00:00:00Z",
                "currentProgressAt": "2020-01-01T00:00:00Z",
            })
            monkeypatch.setattr("relay.daemon_registry.config.DAEMON_RUN_TIMEOUT_MS", 1)
            records = []
            sink = logger.add(lambda message: records.append(message.record))
            try:
                for _ in range(15):
                    registry.reap_stale_runs()
                cancellations = [r for r in records if r["message"] == "Cancelling active run"]
                assert len(cancellations) == 1
                current = registry.daemon_store.get_run_request(request["id"])
                assert current["status"] == "running"
                assert not any(r["extra"].get("recovery_reason") == "execution_lost" for r in records)
                # Repeated stop intent does not rewrite the request every tick.
                registry.reap_stale_runs()
                assert registry.daemon_store.get_run_request(request["id"])["updatedAt"] == current["updatedAt"]
                registry.daemon_store.update_run_request(request["id"], {
                    "state": {**current["state"], "_relay_stop_requested_at": "2020-01-01T00:00:00Z"},
                })
                # A fresh registry must honor the durable log/escalation markers.
                registry2 = DaemonNodeRegistry(sessions, registry.daemon_store, task_store=tasks)
                for _ in range(15):
                    registry2.reap_stale_runs()
                registry2 = DaemonNodeRegistry(sessions, registry.daemon_store, task_store=tasks)
                registry2.reap_stale_runs()
                assert len([r for r in records if r["message"] == "Cancelling active run"]) == 1
                warnings = [r for r in records if r["level"].name == "WARNING"
                            and r["extra"].get("run_id") == command["runId"]
                            and r["extra"].get("recovery_reason") == "execution_lost"]
                assert len(warnings) == 1
                lifecycle = ExecutionLifecycleService(registry2, None)
                status = lifecycle.status(sessions.get_session(command["sessionId"]))
                assert status["blockingReason"] == "execution_lost"
                assert status["canReportGone"] is True
                assert registry2.daemon_store.get_command(command["id"])["status"] == "dispatched"
                if settlement == "reconcile":
                    assert lifecycle.reconcile(command["sessionId"], "alice") is not None
                    assert any(e["type"] == "session.execution_reconciled"
                               for e in sessions.get_session(command["sessionId"])["events"])
                else:
                    registry2.handle_event("sbx_alice", {
                        "type": "run.cancelled", "commandId": command["id"],
                        "leaseId": command["leaseId"], "sessionId": command["sessionId"],
                        "runId": command["runId"], "agent": "codex", "reason": "finally exited",
                    }, "node_token")
                assert registry2.daemon_store.active_run_request_for_task(task["id"]) is None
                assert registry2.daemon_store.get_command(command["id"])["status"] == "cancelled"
            finally:
                logger.remove(sink)

    asyncio.run(run_flow())


@pytest.mark.parametrize("lost_response", [False, True])
def test_complete_work_report_survives_terminal_delivery_retry(lost_response):
    async def flow():
        with TemporaryDirectory() as root:
            sessions, daemon, registry = _pipeline_registry(root, work_results=True)
            task = registry.task_store.create_task({"title": "Report once", "acceptancePolicy": "automatic"})
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Report once", "taskId": task["id"], "assignments": [{"agent": "codex"}],
            })
            [command] = registry.take_commands("sbx_alice", "node_token")
            _start_run(registry, command)
            report = {"runId": command["runId"], "status": "done", "work": {
                "status": "done", "evidence": ["Linked cwd report regression passed"],
            }}
            event = {
                "type": "run.completed", "commandId": command["id"], "sessionId": session["id"],
                "runId": command["runId"], "agent": command["agent"], "exitCode": 0, "roundResult": report,
            }
            if lost_response:
                # Accepted transaction, but the daemon never receives its response.
                registry.handle_event("sbx_alice", event, "node_token")
            else:
                # The timeout happens before the backend receives any event.
                assert sessions.get_session(session["id"])["status"] == "running"
                assert daemon.get_command(command["id"])["status"] == "dispatched"
            assert registry.take_commands("sbx_alice", "node_token") == []
            registry.handle_event("sbx_alice", event, "node_token")
            snapshot = sessions.get_session(session["id"])
            registry.handle_event("sbx_alice", event, "node_token")
            assert sessions.get_session(session["id"]) == snapshot
            assert registry.take_commands("sbx_alice", "node_token") == []
            assert len(snapshot["agentRuns"]) == 1
            assert snapshot["workOutcome"] == "reported_done"
            updated = registry.task_store.get_task(task["id"])
            assert updated["status"] == "done"
            reports = [e for e in updated["events"] if e.get("roundResult")]
            assert len(reports) == 1
            assert reports[0]["roundResult"]["status"] == "done"
            assert snapshot["agentRuns"][0]["workResult"]["evidence"] == report["work"]["evidence"]
            completed = [e for e in snapshot["events"] if e["type"] == "agent.completed"]
            assert len(completed) == 1
            assert completed[0]["workResult"]["evidence"] == report["work"]["evidence"]
    asyncio.run(flow())


@pytest.mark.parametrize("exit_code", [0, 1])
@pytest.mark.parametrize("extra", [{}, {"work": {"status": "done"}}, {"work": {"status": "blocked", "evidence": None}}, {"work": {"status": "blocked"}}])
def test_builder_question_stops_review_and_keeps_options(extra, exit_code):
    async def flow():
        with TemporaryDirectory() as root:
            _, _, registry = _pipeline_registry(root, work_results=True)
            task = registry.task_store.create_task({"title": "Publish", "acceptancePolicy": "automatic"})
            session = await ServerDaemonNodeBackend(registry).run("sbx_alice", {
                "taskGoal": "Publish", "taskId": task["id"],
                "assignments": [
                    {"assignmentId": "build", "agent": "codex", "mode": "action", "required": True},
                    {"assignmentId": "review", "agent": "claude", "mode": "review", "required": True},
                ],
            })
            command, = registry.take_commands("sbx_alice", "node_token")
            _start_run(registry, command)
            registry.handle_event("sbx_alice", {
                "type": "run.completed", "commandId": command["id"], "sessionId": session["id"],
                "runId": command["runId"], "agent": command["agent"], "exitCode": exit_code,
                "roundResult": {"status": "blocked", "note": "Publish?", "options": ["Yes", "No"], **extra},
                "nextSteps": ["Add tests"],
            }, "node_token")
            assert registry.take_commands("sbx_alice", "node_token") == []
            current = registry.task_store.get_task(task["id"])
            assert current["status"] == "waiting_for_human"
            assert current["waitingRequest"]["inputQuestion"] == "Publish?"
            assert current["waitingRequest"]["inputOptions"] == ["Yes", "No"]

    asyncio.run(flow())
