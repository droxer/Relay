from __future__ import annotations

from task_setup import mark_task_ready
from automation_helpers import computer_for_automation

from store_fixtures import create_run_request_on_node

import pytest

import asyncio
from datetime import date, datetime, UTC
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient
from app_state_helpers import replace_app_context
from relay.app import create_app
from relay.core.computer_identity import computer_id
from relay.persistence.listeners import thread_activity_key
from relay.tasks.routine_occurrences import active_routine_occurrence

from automation_helpers import DAILY_TRIGGERS, WEEKLY_TRIGGERS, fire_now
from issue_projects import PROJECT_CAPABILITY, project_for_agents
from user_ids import user_id

ALICE = user_id("alice")
BOB = user_id("bob")

# A routine's run is the one kind of work that dispatches outside a project.
ROUTINE_RUN = {"sourceRoutineId": "routine_nightly"}


def _bootstrap_admin(client: TestClient) -> None:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "token": "admin_token",
            "username": "admin",
            "email": "admin@example.com", "password": "kestrel-vault-7719",
        },
    )
    assert response.status_code == 200


def _create_account(client: TestClient, username: str, *, user_id: str) -> None:
    client = _setup_admin_client(client)
    response = client.post(
        "/api/v1/admin/accounts",
        json={
            "username": username,
            "email": f"{username}@example.com", "password": "userpass",
            "role": "user",
            "userId": user_id,
        },
    )
    assert response.status_code == 201


def _login(client: TestClient, username: str, password: str = "userpass") -> None:
    response = client.post(
        "/api/v1/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200


def _setup_admin_client(client: TestClient) -> TestClient:
    """Keep administrative fixture setup separate from the tested caller."""
    admin = TestClient(client.app)
    _login(admin, "admin", "kestrel-vault-7719")
    return admin


def _mark_run_executing(client: TestClient, command: dict) -> None:
    response = client.post(
        "/api/v1/daemon-nodes/sbx_alice/events",
        json={
            "type": "run.executing",
            "commandId": command["id"],
            **({"leaseId": command["leaseId"]} if command.get("leaseId") else {}),
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": command["agent"],
        },
        headers={"Authorization": "Bearer node_token"},
    )
    assert response.status_code == 200, response.text


def _complete_lead_synthesis(client: TestClient, first: dict, *, task_id: str) -> None:
    task = client.get(f"/api/v1/tasks/{task_id}")
    assert task.status_code == 200
    assert task.json()["status"] == "running"
    commands = client.get(
        "/api/v1/daemon-nodes/sbx_alice/commands",
        headers={"Authorization": "Bearer node_token"},
    )
    assert commands.status_code == 200
    [final] = commands.json()["commands"]
    assert final["logicalAgentId"] == first["logicalAgentId"]
    assert final["runId"] != first["runId"]
    _mark_run_executing(client, final)
    completed = client.post(
        "/api/v1/daemon-nodes/sbx_alice/events",
        json={
            "type": "run.completed",
            "commandId": final["id"],
            **({"leaseId": final["leaseId"]} if final.get("leaseId") else {}),
            "sessionId": final["sessionId"],
            "runId": final["runId"],
            "agent": final["agent"],
            "exitCode": 0,
            "agentLog": "Lead verified the crew's contributions.",
        },
        headers={"Authorization": "Bearer node_token"},
    )
    assert completed.status_code == 200, completed.text


def _create_agent(
    client: TestClient,
    user_id: str,
    *,
    executor_kind: str = "codex",
    node_id: str | None = None,
) -> dict:
    client = _setup_admin_client(client)
    if node_id:
        # node_id names a node the caller already registered (usually
        # through the real registration route) — reuse its identity.
        node = client.app.state.registry.get(node_id)
        assert node is not None, f"node {node_id} must be registered first"
        target_computer_id = computer_id(node)
    else:
        # No explicit node: give this user's test computer a stable,
        # offline identity so creation succeeds without auto-placing the
        # agent. Tests relying on "no ready node yet" behavior depend on
        # this staying offline (status "stopped").
        offline_node_id = f"offline_node_{user_id}"
        existing = client.app.state.registry.get(offline_node_id)
        # supportedAgents is a registration-payload field only; the registry
        # never persists it on the stored node record (it's folded into the
        # "agents" status dict and then dropped). Reading it back off
        # `existing` is always empty, so re-registering here would silently
        # forget every runtime a prior call had already made ready. Read the
        # runtimes this node is actually ready for instead.
        existing_ready = {
            kind
            for kind, status_value in (existing or {}).get("agents", {}).items()
            if status_value == "ready"
        }
        node = client.app.state.registry.register(
            {
                "sandboxId": offline_node_id,
                "userId": user_id,
                "workspaceId": f"machine-{user_id}",
                "token": "node_token",
                "workspacePath": f"/workspace/{user_id}",
                "protocolVersion": 1,
                "supportedAgents": sorted(existing_ready | {executor_kind}),
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "stopped",
            }
        )
        target_computer_id = computer_id(node)
    response = client.post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": user_id,
            "displayName": f"{executor_kind.title()} Task Agent",
            "executorKind": executor_kind,
            "defaultRole": "implementer",
            "computerId": target_computer_id,
        },
    )
    assert response.status_code == 201
    agent = response.json()["agent"]
    already_placed = client.app.state.agent_placement_store.list_placements(
        agent_id=agent["id"]
    )
    if node_id and not already_placed:
        placement = client.post(
            f"/api/v1/admin/agents/{agent['id']}/placements",
            json={"daemonNodeId": node_id},
        )
        assert placement.status_code == 201
    return agent


def test_task_create_update_and_retired_claim_next(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)

        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=agent),
                "title": "Ship backlog",
                "description": "Add the task board.",
                "priority": "high",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "dueDate": "2026-06-30",
                "isRoutine": True,
                "routineTriggers": WEEKLY_TRIGGERS,
                "routineState": "paused",
            },
        )
        assert created.status_code == 201
        task = created.json()
        assert task["assigneeUserId"] == ALICE
        assert task["dueDate"] == "2026-06-30"
        assert task["isRoutine"] is True
        assert task["routineTriggers"] == WEEKLY_TRIGGERS
        assert task["routineState"] == "paused"
        assert "routineNextRunAt" not in task

        _login(client, "alice")
        updated = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={
                "priority": "low",
                "assignedAgentId": agent["id"],
                "routineTriggers": DAILY_TRIGGERS,
                "routineState": "paused",
            },
        )
        assert updated.status_code == 200
        assert updated.json()["assignedAgent"] == "codex"
        assert updated.json()["status"] == "backlog"
        assert updated.json()["routineTriggers"] == DAILY_TRIGGERS
        assert updated.json()["routineState"] == "paused"

        skipped_routine = client.post(
            "/api/v1/tasks/claim-next",
            json={"agent": "codex", "assigneeUserId": ALICE},
        )
        assert skipped_routine.status_code == 404

        project = project_for_agents(app.state.project_store, ALICE, [agent])
        rejected = client.post(
            "/api/v1/tasks",
            json={"title": "Cannot skip backlog", "projectId": project["id"],
                  "assignedAgentId": agent["id"], "status": "assigned"},
        )
        assert rejected.status_code == 400
        assert rejected.json()["detail"] == "New tasks must enter Backlog."
        normal = client.post(
            "/api/v1/tasks",
            json={
                "title": "Claim normal backlog",
                "projectId": project["id"],
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
            },
        )
        assert normal.status_code == 201
        assert normal.json()["status"] == "backlog"
        ready = client.patch(f"/api/v1/tasks/{normal.json()['id']}", json={"status": "assigned"})
        assert ready.status_code == 200

        claimed = client.post(
            "/api/v1/tasks/claim-next",
            json={"agent": "codex", "assigneeUserId": ALICE},
        )
        assert claimed.status_code == 404
        assert (
            client.get(f"/api/v1/tasks/{normal.json()['id']}").json()["status"]
            == "assigned"
        )


def test_task_collaboration_style_is_validated(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")

        invalid = client.post(
            "/api/v1/tasks",
            json={
                "title": "Bad style",
                "ownerUserId": ALICE,
                "collaborationStyle": "debate",
            },
        )
        assert invalid.status_code == 400
        assert "collaborationStyle must be one of" in invalid.json()["detail"]

        created = client.post(
            "/api/v1/tasks",
            json={
                "title": "Good style",
                "ownerUserId": ALICE,
                "collaborationStyle": "build_review",
            },
        )
        assert created.status_code == 201
        task = created.json()
        assert task["collaborationStyle"] == "build_review"

        _login(client, "alice")
        rejected_solo = client.patch(
            f"/api/v1/tasks/{task['id']}", json={"collaborationStyle": "solo"},
        )
        assert rejected_solo.status_code == 400

        cleared = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"collaborationStyle": ""},
        )
        assert cleared.status_code == 200
        assert "collaborationStyle" not in cleared.json()


def test_task_lists_are_compact_and_detail_keeps_history(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)

        created = client.post("/api/v1/tasks", json={"title": "Compact task"})
        assert created.status_code == 201
        task_id = created.json()["id"]
        updated = client.patch(
            f"/api/v1/tasks/{task_id}", json={"description": "Updated"}
        )
        assert updated.status_code == 200
        app.state.task_store.record_activity(task_id, "Summary activity")

        page = client.get("/api/v1/tasks?limit=1").raise_for_status().json()
        assert page["nextCursor"] is None
        record = page["tasks"][0]
        assert record["id"] == task_id
        assert "events" not in record and "activity" not in record
        assert record["eventCount"] >= 2 and record["activityCount"] == 1

        listed = client.get("/api/v1/tasks?view=summary&limit=1")
        assert listed.status_code == 200
        summary = listed.json()["tasks"][0]
        assert summary["id"] == task_id
        assert "events" not in summary
        assert "activity" not in summary
        assert summary["eventCount"] >= 2
        assert summary["activityCount"] == 1
        assert summary["lastActivity"]["message"] == "Summary activity"

        detail = client.get(f"/api/v1/tasks/{task_id}")
        assert detail.status_code == 200
        assert len(detail.json()["events"]) == summary["eventCount"]
        assert len(detail.json()["activity"]) == summary["activityCount"]


@pytest.mark.parametrize("is_routine", [False, True])
def test_creation_audit_uses_the_authenticated_creator(monkeypatch, is_routine) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        admin_id = client.get("/api/v1/auth/me").json()["user"]["userId"]
        forged = {"createdByUserId": ALICE, "createdByAgentId": "spoofed", "createdAt": "2000-01-01T00:00:00Z"}
        workspace = {"computerId": computer_for_automation(client, ALICE)} if is_routine else {}
        task = client.post("/api/v1/tasks", json={
            "title": "Audit record", "ownerUserId": ALICE, "isRoutine": is_routine, **workspace, **forged,
        }).raise_for_status().json()
        assert task["createdByUserId"] == admin_id
        assert "createdByAgentId" not in task
        assert task["events"][0]["createdByUserId"] == admin_id
        assert task["createdAt"] == task["events"][0]["timestamp"] != forged["createdAt"]

        _login(client, "alice")
        path = f"/api/v1/tasks/{task['id']}"
        updated = client.patch(path, json={"title": "Renamed", **forged}).raise_for_status().json()
        assert updated["createdByUserId"] == admin_id
        assert "createdByAgentId" not in updated
        assert updated["createdAt"] == task["createdAt"]
        record = client.get(f"{path}?view=record").raise_for_status().json()
        assert record["createdByUserId"] == admin_id
        assert record["creatorDisplayName"] == "admin"

        legacy = client.app.state.task_store.create_task({"title": "Older task", "ownerUserId": ALICE})
        legacy_record = client.get(f"/api/v1/tasks/{legacy['id']}?view=record").raise_for_status().json()
        assert "createdByUserId" not in legacy_record
        assert legacy_record["createdAt"] == legacy["createdAt"]


def test_task_summary_view_without_limit_preserves_completeness(monkeypatch) -> None:
    # Summary projection must preserve the complete task collection.
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        observed: dict[str, object] = {}

        def list_task_summaries(*, user_id=None, limit=None, project_id=None, scope=None, computer_id=None):
            observed.update(user_id=user_id, limit=limit, project_id=project_id, scope=scope)
            return []

        monkeypatch.setattr(
            app.state.task_store, "list_task_summaries", list_task_summaries
        )

        response = client.get("/api/v1/tasks?view=summary")

        assert response.status_code == 200
        assert observed == {"user_id": client.get("/api/v1/auth/me").json()["user"]["userId"], "limit": None, "project_id": None, "scope": None}


def test_routine_create_defaults_to_paused(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")

        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, ALICE),
                "title": "Daily routine",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "isRoutine": True,
                "routineTriggers": DAILY_TRIGGERS,
            },
        )

        assert created.status_code == 201
        task = created.json()
        assert task["routineState"] == "paused"
        assert "routineNextRunAt" not in task

        run_now_only = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, ALICE),
                "title": "Manual routine",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "isRoutine": True,
            },
        )

        assert run_now_only.status_code == 201
        assert run_now_only.json()["routineTriggers"] == []
        assert "routineNextRunAt" not in run_now_only.json()


def test_routine_next_run_follows_the_schedule_timezone(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)

        tokyo = [{"kind": "schedule", "schedule": {"timezone": "Asia/Tokyo", "repeat": {"every": "day", "at": "09:00"}}}]
        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=agent),
                "title": "Timezone-aware routine",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
                "isRoutine": True,
                "routineState": "active",
                "routineTriggers": tokyo,
            },
        )

        assert created.status_code == 201, created.text
        assert created.json()["routineNextRunAt"].endswith("T00:00:00+00:00")


def test_routine_schedule_change_and_resume_recalculate_next_run(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=agent),
                "title": "Routine",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "isRoutine": True,
                "routineTriggers": DAILY_TRIGGERS,
                "routineState": "paused",
                "assignedAgentId": agent["id"],
            },
        )
        assert created.status_code == 201
        path = f"/api/v1/tasks/{created.json()['id']}"
        _login(client, "alice")
        resumed = client.patch(path, json={"routineState": "active"})
        assert resumed.status_code == 200
        assert resumed.json()["routineNextRunAt"].endswith("T09:00:00+00:00")

        ten = [{"kind": "schedule", "schedule": {"timezone": "UTC", "repeat": {"every": "day", "at": "10:00"}}}]
        schedule_changed = client.patch(path, json={"routineTriggers": ten})
        assert schedule_changed.status_code == 200
        assert schedule_changed.json()["routineNextRunAt"].endswith("T10:00:00+00:00")

        title_changed = client.patch(path, json={"title": "Renamed routine"})
        assert title_changed.status_code == 200
        assert title_changed.json()["routineNextRunAt"] == schedule_changed.json()["routineNextRunAt"]


@pytest.mark.parametrize("owns_task", [False, True])
def test_marking_task_done_only_completes_task_scoped_session(
    monkeypatch, owns_task
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])

        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Write the report",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "createSession": True,
            },
        )
        assert created.status_code == 201
        task = created.json()
        [session_id] = task["linkedSessionIds"]
        if owns_task:
            from relay.sessions.controller import SessionController

            SessionController(
                client.app.state.session_store
            ).record_collaboration_round_started(
                session_id,
                {
                    "roundId": "task-round",
                    "collaborationId": "task-work",
                    "workScope": {"kind": "task", "taskId": task["id"]},
                },
            )

        _login(client, "alice")
        session = client.get(f"/api/v1/threads/{session_id}")
        assert session.status_code == 200
        assert session.json()["status"] == "running"

        client.app.state.task_store.update_task(task["id"], {"status": "review"})
        _login(client, "alice")
        updated = client.patch(f"/api/v1/tasks/{task['id']}", json={"status": "done"})
        assert updated.status_code == 200
        assert updated.json()["status"] == "done"

        completed = client.get(f"/api/v1/threads/{session_id}")
        assert completed.status_code == 200
        body = completed.json()
        assert body["status"] == ("completed" if owns_task else "running")
        if owns_task:
            assert body["finalOutcome"] == "Task accepted after review."
            assert body["events"][-1]["type"] == "session.completed"


def test_assigned_backlog_waits_for_scheduler_and_start_can_dispatch_manually(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200

        agent = _create_agent(client, ALICE, node_id="sbx_alice")

        project = project_for_agents(client.app.state.project_store, ALICE, [agent])
        assert (
            client.app.state.agent_placement_store.list_placements(agent_id=agent["id"])
            != []
        )

        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Run from backlog",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
            },
        )
        assert created.status_code == 201
        _login(client, "alice")
        task = mark_task_ready(client, created.json())
        assert task["status"] == "assigned"
        assert task["linkedSessionIds"] == []

        pending_commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert pending_commands.status_code == 200
        assert pending_commands.json()["commands"] == []

        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert started.status_code == 202
        assert started.json()["session"]["id"]
        assert started.json()["task"]["id"] == task["id"]
        assert started.json()["task"]["status"] == "assigned"
        assert started.json()["task"]["workflowStage"] == "assigned"
        assert started.json()["task"]["linkedSessionIds"] == [
            started.json()["session"]["id"]
        ]

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [command] = commands.json()["commands"]
        assert command["type"] == "run.start"
        assert command["logicalAgentId"] == agent["id"]
        assert command["agent"] == "codex"
        assert command["sessionId"] == started.json()["session"]["id"]
        assert command["taskGoal"] == "Run from backlog"
        assert command["reportExecutionStarted"] is True

        executing = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.executing",
                "commandId": command["id"],
                "leaseId": command["leaseId"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": command["agent"],
            },
            headers={"Authorization": "Bearer node_token"},
        )
        assert executing.status_code == 200, executing.text
        active = client.get(f"/api/v1/tasks/{task['id']}").json()
        assert active["status"] == "running"
        assert active["workflowStage"] == "running"


@pytest.mark.parametrize("permission_mode", ["ask", "yolo"])
@pytest.mark.parametrize("executor_kind", ["claude", "codex", "opencode", "pi"])
def test_task_start_uses_agent_selected_execution(monkeypatch, permission_mode, executor_kind) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": [executor_kind],
                "sandboxMode": "none",
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        agent = _create_agent(client, ALICE, executor_kind=executor_kind, node_id="sbx_alice")
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])
        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Explain backlog",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
            },
        )
        assert created.status_code == 201
        task_id = created.json()["id"]

        _login(client, "alice")
        assert created.json()["permissionMode"] == "ask"
        task_path = f"/api/v1/tasks/{task_id}"
        assert client.patch(task_path, json={"permissionMode": "invalid"}).status_code == 400
        updated = client.patch(task_path, json={"permissionMode": permission_mode})
        assert updated.status_code == 200, updated.text
        assert client.get(task_path).json()["permissionMode"] == permission_mode
        started = client.post(f"{task_path}/runs", json={})
        assert started.status_code == 202

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [command] = commands.json()["commands"]
        assert command["agent"] == executor_kind
        assert "mode" not in command
        assert command["state"]["task_goal"] == "Explain backlog"

        headers = {"Authorization": "Bearer node_token"}
        command_scope = {
            "type": "run.permission_requested",
            "commandId": command["id"],
            "leaseId": command["leaseId"],
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": command["agent"],
        }
        for questions, expected in (
            ([], "allow" if permission_mode == "yolo" else "pending"),
            ([{"id": "q1", "text": "Which draft?", "options": []}], "pending"),
        ):
            request_id = f"perm_{1 + bool(questions):016x}"
            event = {
                **command_scope,
                "request": {"id": request_id, "toolName": "test-tool", "input": "{}", "questions": questions},
            }
            for _ in range(2):
                prompt = client.post("/api/v1/daemon-nodes/sbx_alice/events", json=event, headers=headers)
                assert prompt.status_code == 200, prompt.text
            answer = client.get(
                f"/api/v1/daemon-nodes/sbx_alice/permission-requests/{request_id}",
                params={"sessionId": command["sessionId"]},
                headers=headers,
            )
            assert answer.json()["status"] == expected
        thread = client.get(f"/api/v1/threads/{command['sessionId']}").json()
        pending_count = 1 if permission_mode == "yolo" else 2
        assert len(thread["permissionRequests"]) == pending_count
        notices = client.get("/api/v1/notifications").json()["notifications"]
        assert sum(item["kind"] == "permission_requested" for item in notices) == pending_count
        if permission_mode == "yolo":
            approvals = [
                event for event in thread["events"]
                if event["type"] == "agent.permission_resolved" and event.get("permissionMode") == "yolo"
            ]
            assert len(approvals) == 1
            assert approvals[0]["decision"] == "allow"
            assert not thread.get("permissionGrants")


@pytest.mark.parametrize(
    "task_mode,thread_mode,link,expected",
    [
        ("yolo", None, "owned", "allow"),
        ("ask", None, "owned", "pending"),
        ("yolo", "ask", "owned", "pending"),
        ("yolo", None, "none", "pending"),
        ("yolo", None, "foreign", "pending"),
        ("yolo", None, "ambiguous", "pending"),
    ],
)
def test_task_thread_message_applies_tool_permission_mode(
    monkeypatch, tmp_path, task_mode, thread_mode, link, expected,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap_admin(client)
    _create_account(client, "alice", user_id="alice")
    if link == "foreign":
        _create_account(client, "bob", user_id="bob")
    registered = client.post(
        "/api/v1/daemon-node-registrations",
        json={
            "sandboxId": "sbx_alice", "userId": ALICE, "token": "node_token",
            "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex"], "sandboxMode": "none", "status": "ready",
            "capabilities": ["workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
        },
        headers={"Authorization": "Bearer ui_token"},
    )
    assert registered.status_code == 200, registered.text
    agent = _create_agent(client, ALICE, node_id="sbx_alice")
    project = project_for_agents(app.state.project_store, ALICE, [agent])
    _login(client, "alice")
    created = client.post("/api/v1/tasks", json={
        "projectId": project["id"], "title": "Task discussion", "assignedAgentId": agent["id"],
        "createSession": True, "permissionMode": task_mode,
    })
    assert created.status_code == 201, created.text
    task = created.json()
    [thread_id] = task["linkedSessionIds"]
    if link in ("none", "foreign"):
        app.state.task_store.unlink_session(task["id"], thread_id)
    if link in ("foreign", "ambiguous"):
        other_task = app.state.task_store.create_task({
            "projectId": project["id"], "title": "Another task", "permissionMode": "yolo",
            "ownerUserId": BOB if link == "foreign" else ALICE,
        })
        app.state.task_store.link_session(other_task["id"], thread_id)
    thread_path = f"/api/v1/threads/{thread_id}"
    context = client.get("/api/v1/tasks", params={
        "view": "summary", "scope": "thread", "threadId": thread_id,
    })
    assert context.status_code == 200, context.text
    assert context.json()["threadTaskContext"]["permissionMode"] == (
        task_mode if link == "owned" else "ask"
    )
    if thread_mode:
        assert client.put(f"{thread_path}/permission-mode", json={"mode": thread_mode}).status_code == 200

    sent = client.post(f"{thread_path}/messages", json={"text": "Explain the approach"})
    assert sent.status_code == 202, sent.text
    assert sent.json()["collaborationRounds"][-1]["workScope"] == {"kind": "thread"}
    assert app.state.registry.daemon_store.active_run_request_for_task(task["id"]) is None
    node_path = "/api/v1/daemon-nodes/sbx_alice"
    headers = {"Authorization": "Bearer node_token"}
    [command] = client.get(f"{node_path}/commands", headers=headers).json()["commands"]
    _mark_run_executing(client, command)
    actual_mode = client.get(thread_path).json()["execution"]["permissionMode"]
    for request_id, questions, verdict in (
        ("perm_0000000000000001", [], expected),
        ("perm_0000000000000002", [{"id": "q1", "text": "Which draft?", "options": []}], "pending"),
    ):
        prompt = client.post(f"{node_path}/events", headers=headers, json={
            "type": "run.permission_requested", "commandId": command["id"], "leaseId": command["leaseId"],
            "sessionId": thread_id, "runId": command["runId"], "agent": command["agent"],
            "request": {"id": request_id, "toolName": "test-tool", "input": "{}", "questions": questions},
        })
        assert prompt.status_code == 200, prompt.text
        answer = client.get(f"{node_path}/permission-requests/{request_id}", headers=headers, params={"sessionId": thread_id})
        assert answer.json() == {"status": verdict}
    assert actual_mode == ("yolo" if expected == "allow" else "ask")


def test_task_start_requests_managed_capacity_when_no_node_is_ready(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        # Managed capacity is requested on the projectless path, which only a
        # routine's own runs take now; project work waits for its computer.
        task = app.state.task_store.create_task(
            {
                **ROUTINE_RUN,
                "title": "Provision before running",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgent": "codex",
                "assignedAgentId": agent["id"],
                "status": "assigned",
            }
        )

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202
        assert started.json()["session"] is None
        assert started.json()["task"]["activity"][-1]["message"] == (
            "Managed node provisioning requested."
        )
        [managed] = app.state.managed_node_store.list_nodes()
        assert managed["userId"] == ALICE


def test_task_start_reports_restart_of_stopped_managed_capacity(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        managed = app.state.managed_node_store.create_node({"userId": ALICE})
        app.state.managed_node_store.update_node(
            managed["id"], {"desiredState": "stopped"}
        )
        # Managed capacity is requested on the projectless path, which only a
        # routine's own runs take now; project work waits for its computer.
        task = app.state.task_store.create_task(
            {
                **ROUTINE_RUN,
                "title": "Restart managed capacity",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgent": "codex",
                "assignedAgentId": agent["id"],
                "status": "assigned",
            }
        )

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202
        assert started.json()["task"]["activity"][-1]["message"] == (
            "Managed node provisioning requested."
        )
        restarted = app.state.managed_node_store.get_node(managed["id"])
        assert restarted["desiredState"] == "running"
        assert restarted["phase"] == "requested"


def test_task_start_runs_multi_agent_adaptive_pipeline(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["claude", "codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        claude_agent = _create_agent(
            client, ALICE, executor_kind="claude", node_id="sbx_alice"
        )
        codex_agent = _create_agent(client, ALICE, node_id="sbx_alice")
        # The crew is the project's roster, lead first.
        project = project_for_agents(client.app.state.project_store, ALICE, [claude_agent, codex_agent])
        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Plan onboarding",
                "description": "Discuss rollout and implementation.",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        )
        assert created.status_code == 201

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{created.json()['id']}/runs", json={})
        assert started.status_code == 202
        session_id = started.json()["session"]["id"]
        assert started.json()["task"]["linkedSessionIds"] == [session_id]
        assert started.json()["task"]["status"] == "assigned"

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [first] = commands.json()["commands"]
        assert first["agent"] == "claude"
        assert "mode" not in first
        assert (
            first["taskGoal"]
            == "Plan onboarding\n\nDiscuss rollout and implementation."
        )
        _mark_run_executing(client, first)

        completed_first = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.completed",
                "commandId": first["id"],
                **({"leaseId": first["leaseId"]} if first.get("leaseId") else {}),
                "sessionId": first["sessionId"],
                "runId": first["runId"],
                "agent": "claude",
                "exitCode": 0,
                "agentLog": "Planner says define milestones.",
            },
            headers={"Authorization": "Bearer node_token"},
        )
        assert completed_first.status_code == 200

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [second] = commands.json()["commands"]
        assert second["agent"] == "codex"
        assert "mode" not in second
        assert "prior_conversation" in second["state"]
        assert "prior_agent_bridge" not in second["state"]
        _mark_run_executing(client, second)

        completed_second = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.completed",
                "commandId": second["id"],
                **({"leaseId": second["leaseId"]} if second.get("leaseId") else {}),
                "sessionId": second["sessionId"],
                "runId": second["runId"],
                "agent": "codex",
                "exitCode": 0,
                "agentLog": "Engineer says implementation is feasible.",
            },
            headers={"Authorization": "Bearer node_token"},
        )
        assert completed_second.status_code == 200

        _complete_lead_synthesis(client, first, task_id=created.json()["id"])
        task = client.get(f"/api/v1/tasks/{created.json()['id']}")
        assert task.status_code == 200
        assert task.json()["status"] == "done"
        assert task.json()["linkedSessionIds"] == [session_id]
        assert all(
            item["message"] != "Discussion started." for item in task.json()["activity"]
        )


def test_unassigned_project_task_runs_the_project_roster(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        # Simulate the control-plane provisioning record that authorizes this
        # daemon to register on Alice's behalf.
        provisioned = app.state.registry.register(
            {
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "nodeLocation": "user-device",
                "protocolVersion": 1,
                "supportedAgents": [],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "stopped",
            },
            "ui_token",
            authorized_node_location="user-device",
        )
        computer = computer_id(provisioned)
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["claude", "codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        assert app.state.agent_store.list_agents(supervisor_user_id="alice") == []
        named = client.post(
            "/api/v1/admin/agents",
            json={
                "supervisorUserId": ALICE,
                "displayName": "Builder",
                "executorKind": "codex",
                "defaultRole": "implementer",
                "computerId": computer,
            },
        )
        assert named.status_code == 201, named.text
        reviewer = client.post(
            "/api/v1/admin/agents",
            json={
                "supervisorUserId": ALICE,
                "displayName": "Reviewer",
                "executorKind": "claude",
                "defaultRole": "reviewer",
                "computerId": computer,
            },
        )
        assert reviewer.status_code == 201, reviewer.text
        project = project_for_agents(
            app.state.project_store, ALICE, [named.json()["agent"], reviewer.json()["agent"]]
        )
        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Design checkout recovery",
                "description": "Find the right implementation plan and risks.",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        )
        assert created.status_code == 201
        assert "assignedAgent" not in created.json()

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{created.json()['id']}/runs", json={})
        assert started.status_code == 202
        session = started.json()["session"]
        assert session is not None
        assert started.json()["task"]["linkedSessionIds"] == [session["id"]]
        # The first participant is admitted immediately; the remaining named
        # agents are admitted as the coordinated round advances.
        assert session["participantAgentIds"] == [named.json()["agent"]["id"]]

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [first] = commands.json()["commands"]
        assert first["logicalAgentId"] == named.json()["agent"]["id"]
        _mark_run_executing(client, first)

        completed_first = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.completed",
                "commandId": first["id"],
                **({"leaseId": first["leaseId"]} if first.get("leaseId") else {}),
                "sessionId": first["sessionId"],
                "runId": first["runId"],
                "agent": first["agent"],
                "exitCode": 0,
                "agentLog": "Builder proposes the implementation.",
            },
            headers={"Authorization": "Bearer node_token"},
        )
        assert completed_first.status_code == 200, completed_first.text

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [second] = commands.json()["commands"]
        assert second["logicalAgentId"] == reviewer.json()["agent"]["id"]
        assert "prior_conversation" in second["state"]
        assert "prior_agent_bridge" not in second["state"]
        _mark_run_executing(client, second)

        completed_second = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.completed",
                "commandId": second["id"],
                **({"leaseId": second["leaseId"]} if second.get("leaseId") else {}),
                "sessionId": second["sessionId"],
                "runId": second["runId"],
                "agent": second["agent"],
                "exitCode": 0,
                "agentLog": "Reviewer accepts the implementation.",
            },
            headers={"Authorization": "Bearer node_token"},
        )
        assert completed_second.status_code == 200, completed_second.text
        _complete_lead_synthesis(client, first, task_id=created.json()["id"])
        finished = client.get(f"/api/v1/tasks/{created.json()['id']}")
        assert finished.status_code == 200
        assert finished.json()["status"] == "done"

        # Dropping the reviewer from the roster leaves the lead to run alone.
        app.state.project_store.update_project(
            project["id"],
            {"members": [member for member in project["members"] if member["agentId"] == named.json()["agent"]["id"]]},
            expected_version=project["version"],
        )
        single = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Run with the one remaining named agent",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        )
        assert single.status_code == 201, single.text
        single_started = client.post(
            f"/api/v1/tasks/{single.json()['id']}/runs", json={}
        )
        assert single_started.status_code == 202, single_started.text
        assert single_started.json()["session"] is not None
        single_commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert single_commands.status_code == 200
        [single_command] = single_commands.json()["commands"]
        assert single_command["logicalAgentId"] == named.json()["agent"]["id"]


def test_agent_selected_review_work_uses_normal_task_completion(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        agent = _create_agent(client, ALICE, node_id="sbx_alice")
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])
        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Audit the release",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        )
        assert created.status_code == 201

        _login(client, "alice")
        started = client.post(
            f"/api/v1/tasks/{created.json()['id']}/runs",
            json={
                "assignments": [{"agentId": agent["id"], "agent": "codex"}],
            },
        )
        assert started.status_code == 202

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [command] = commands.json()["commands"]
        assert "mode" not in command
        _mark_run_executing(client, command)

        completed = client.post(
            "/api/v1/daemon-nodes/sbx_alice/events",
            json={
                "type": "run.completed",
                "commandId": command["id"],
                **({"leaseId": command["leaseId"]} if command.get("leaseId") else {}),
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 0,
                "agentLog": "Review passed with notes.",
            },
            headers={"Authorization": "Bearer node_token"},
        )
        assert completed.status_code == 200

        task = client.get(f"/api/v1/tasks/{created.json()['id']}")
        assert task.status_code == 200
        assert task.json()["status"] == "done"


def test_agentless_routine_cannot_start_as_team_discussion(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")

    class FixedDate(date):
        @classmethod
        def today(cls) -> date:
            return cls(2026, 6, 26)

    with TemporaryDirectory() as root:
        app = create_app(root)
        replace_app_context(app, today=FixedDate.today)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["claude", "codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, ALICE),
                "title": "Weekly retro",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "isRoutine": True,
                "routineTriggers": WEEKLY_TRIGGERS,
                "routineState": "paused",
            },
        )
        assert created.status_code == 201

        _login(client, "alice")
        started = client.post(
            f"/api/v1/tasks/{created.json()['id']}/runs",
            json={
                "assignments": [
                    {"agent": "claude"},
                    {"agent": "codex"},
                ],
            },
        )
        assert started.status_code == 202
        assert started.json()["session"] is None
        assert started.json()["dispatch"]["state"] == "rejected"
        assert started.json()["dispatch"]["code"] == "agent_not_found"


def test_scheduler_dispatches_assigned_backlog_task(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        agent = _create_agent(client, ALICE, node_id="sbx_alice")
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])

        created = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Scheduled backlog",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
            },
        )
        assert created.status_code == 201
        assert asyncio.run(app.state.task_scheduler.tick()).dispatched == 0
        _login(client, "alice")
        mark_task_ready(client, created.json())

        summary_path = "/api/v1/threads?view=summary&include=activity"
        assert client.get(summary_path).json()["sessions"] == []
        notifier = app.state.context.control_plane_notifier
        wait = notifier.wait
        dispatched = False

        async def dispatch_while_list_is_open(key, version, *, timeout):
            nonlocal dispatched
            assert key == thread_activity_key(ALICE)
            if not dispatched:
                dispatched = True
                assert (await app.state.task_scheduler.tick()).dispatched == 1
                assert await wait(key, version, timeout=timeout)
                return
            await wait(key, version, timeout=timeout)

        monkeypatch.setattr(notifier, "wait", dispatch_while_list_is_open)
        monkeypatch.setattr("relay.api.threads.events._STREAM_MAX_SECONDS", 1)
        with notifier.observe(thread_activity_key(BOB)) as bob_version:
            activity = client.get("/api/v1/threads/activity/changes")
            assert activity.status_code == 200
            assert activity.headers["content-type"].startswith("text/event-stream")
            assert activity.text.count("event: changed\ndata: {}\n\n") == 1
            assert notifier.version(thread_activity_key(BOB)) == bob_version

        updated = client.get(f"/api/v1/tasks/{created.json()['id']}")
        assert updated.status_code == 200
        assert updated.json()["status"] == "assigned"
        assert updated.json()["linkedSessionIds"]

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [command] = commands.json()["commands"]
        assert command["type"] == "run.start"
        assert command["agent"] == "codex"
        assert command["sessionId"] == updated.json()["linkedSessionIds"][0]
        assert command["taskGoal"] == "Scheduled backlog"
        [queued] = client.get(summary_path).json()["sessions"]
        assert queued["id"] == command["sessionId"]
        assert queued["taskActivity"]["origin"]["taskId"] == created.json()["id"]

        key = thread_activity_key(ALICE)
        with notifier.observe(key) as queued_version:
            _mark_run_executing(client, command)
            assert notifier.version(key) > queued_version
        [running] = client.get(summary_path).json()["sessions"]
        assert running["id"] == queued["id"]
        assert running["execution"]["phase"] == "running"
        assert running["taskActivity"]["origin"]["status"] == "running"


def test_routine_start_dispatches_occurrence_not_definition(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")

    class FixedDate(date):
        @classmethod
        def today(cls) -> date:
            return cls(2026, 6, 26)

    with TemporaryDirectory() as root:
        app = create_app(root)
        replace_app_context(app, today=FixedDate.today)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        agent = _create_agent(client, ALICE, node_id="sbx_alice")

        identity = computer_for_automation(client, agent=agent)
        _login(client, "alice")
        created = client.post(
            "/api/v1/tasks",
            json={"computerId": identity,
                "title": "Weekly report",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
                "permissionMode": "yolo",
                "isRoutine": True,
                "routineTriggers": WEEKLY_TRIGGERS,
                "routineState": "active",
            },
        )
        assert created.status_code == 201
        task = created.json()
        assert task["isRoutine"] is True
        assert task["status"] == "backlog"
        assert task["linkedSessionIds"] == []

        start = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert start.status_code == 202
        assert start.json()["session"]["id"]
        occurrence = start.json()["task"]
        assert occurrence["id"] != task["id"]
        assert occurrence["isRoutine"] is False
        assert occurrence["status"] == "assigned"
        # Run now runs on the day it is clicked; the overdue schedule slot
        # coalesces into the same run and the clock advances past it.
        assert occurrence["dueDate"] == occurrence["scheduledFor"]
        assert occurrence["sourceRoutineId"] == task["id"]
        assert occurrence["permissionMode"] == "yolo"

        updated_definition = client.get(f"/api/v1/tasks/{task['id']}").json()
        assert updated_definition["status"] == "backlog"
        assert updated_definition["routineNextRunAt"] > datetime.now(UTC).isoformat()
        assert updated_definition["occurrenceIds"] == [occurrence["id"]]
        assert updated_definition["linkedSessionIds"] == [start.json()["session"]["id"]]

        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        [command] = commands.json()["commands"]
        assert command["type"] == "run.start"
        assert command["agent"] == "codex"
        assert command["sessionId"] == start.json()["session"]["id"]
        assert command["taskGoal"].startswith("Weekly report\n")
        assert "Fired by: Manual" in command["taskGoal"]


def test_routine_start_reuses_an_open_overdue_occurrence(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=agent),
                "title": "Retry queued report",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
                "isRoutine": True,
                "routineTriggers": DAILY_TRIGGERS,
                "routineState": "active",
            },
        )
        assert created.status_code == 201
        # Overdue: the schedule's slot has already passed.
        app.state.task_store.update_task(created.json()["id"], {"routineNextRunAt": "2020-01-01T09:00:00+00:00"})

        fired = asyncio.run(app.state.task_scheduler.tick())
        assert fired.fired == 1
        _login(client, "alice")
        definition = client.get(f"/api/v1/tasks/{created.json()['id']}").json()
        [occurrence_id] = definition["occurrenceIds"]
        assert app.state.task_store.get_task(occurrence_id)["status"] == "assigned"

        started = client.post(f"/api/v1/tasks/{definition['id']}/runs", json={})

        assert started.status_code == 202
        assert started.json()["task"]["id"] == occurrence_id
        app.state.task_store.update_task(occurrence_id, {"status": "review"})
        assert (
            active_routine_occurrence(
                app.state.task_store,
                app.state.task_store.get_task(definition["id"]),
            )["id"]
            == occurrence_id
        )

        repeated = client.post(f"/api/v1/tasks/{definition['id']}/runs", json={})

        assert repeated.status_code == 202
        # Review no longer blocks coalesced automation requests. A fresh
        # manual occurrence starts with the requests collected while queued.
        next_id = repeated.json()["task"]["id"]
        assert next_id != occurrence_id
        assert repeated.json()["task"]["routineTriggerKind"] == "manual"
        refreshed = client.get(f"/api/v1/tasks/{definition['id']}").json()
        assert refreshed["occurrenceIds"] == [occurrence_id, next_id]


def test_routine_start_reuses_the_occurrence_assignment_snapshot(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        original_agent = _create_agent(
            client, ALICE, executor_kind="codex", node_id="sbx_alice"
        )
        replacement_agent = _create_agent(
            client, ALICE, executor_kind="claude", node_id="sbx_alice"
        )
        routine = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=original_agent),
                "title": "Stable assignment report",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": original_agent["id"],
                "isRoutine": True,
                "routineTriggers": DAILY_TRIGGERS,
                "routineState": "active",
            },
        ).json()
        occurrence = fire_now(app.state.task_store, routine["id"], run_date="2026-08-30")
        assert occurrence and occurrence["assignedAgentId"] == original_agent["id"]
        _login(client, "alice")
        reassigned = client.patch(
            f"/api/v1/tasks/{routine['id']}",
            json={"assignedAgentId": replacement_agent["id"]},
        )
        assert reassigned.status_code == 200

        started = client.post(f"/api/v1/tasks/{routine['id']}/runs", json={})

        assert started.status_code == 202, started.text
        assert started.json()["task"]["id"] == occurrence["id"]
        assert started.json()["task"]["assignedAgentId"] == original_agent["id"]
        [command] = app.state.registry.take_commands("sbx_alice", "node_token")
        assert command["logicalAgentId"] == original_agent["id"]
        assert command["agent"] == "codex"


def test_claimed_task_rejects_status_and_assignment_updates(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        first = _create_agent(client, ALICE, executor_kind="codex")
        second = _create_agent(client, ALICE, executor_kind="claude")
        project = project_for_agents(client.app.state.project_store, ALICE, [first, second])

        for patch in ({"status": "cancelled"}, {"assignedAgentId": second["id"]},
                      {"status": "done", "assignedAgentId": second["id"]}):
            task = client.post(
                "/api/v1/tasks",
                json={
                    "projectId": project["id"],
                    "ownerUserId": ALICE,
                    "title": "Claimed task",
                    "assigneeUserId": ALICE,
                    "assignedAgentId": first["id"],
                },
            ).json()
            _login(client, "alice")
            mark_task_ready(client, task)
            claimed = client.app.state.task_store.claim_task_for_dispatch(
                task["id"], "codex"
            )
            assert claimed is not None

            updated = client.patch(f"/api/v1/tasks/{task['id']}", json=patch)

            assert updated.status_code == 409
            assert updated.json()["detail"] == "task_execution_active"
            unchanged = client.get(f"/api/v1/tasks/{task['id']}").json()
            assert unchanged["status"] == "assigned"
            assert unchanged["assignedAgentId"] == first["id"]


def test_claimed_task_rejects_pickup_assignment_update(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        first = _create_agent(client, ALICE, executor_kind="codex")
        project = project_for_agents(client.app.state.project_store, ALICE, [first])
        second = _create_agent(client, ALICE, executor_kind="claude")
        task = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "ownerUserId": ALICE,
                "title": "Claimed pickup",
                "assigneeUserId": ALICE,
                "assignedAgentId": first["id"],
            },
        ).json()
        _login(client, "alice")
        mark_task_ready(client, task)
        claimed = client.app.state.task_store.claim_task_for_dispatch(
            task["id"], "codex"
        )
        assert claimed is not None

        response = client.post(
            f"/api/v1/tasks/{task['id']}/pickups",
            json={"agentId": second["id"]},
        )

        assert response.status_code == 409
        assert response.json()["detail"] == "task_execution_active"
        unchanged = client.get(f"/api/v1/tasks/{task['id']}").json()
        assert unchanged["assignedAgentId"] == first["id"]
        assert unchanged["dispatchClaim"] == claimed["dispatchClaim"]


def test_claimed_task_allows_metadata_update(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE, executor_kind="codex")
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])
        task = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "ownerUserId": ALICE,
                "title": "Original title",
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
            },
        ).json()
        _login(client, "alice")
        mark_task_ready(client, task)
        claimed = client.app.state.task_store.claim_task_for_dispatch(
            task["id"], "codex"
        )
        assert claimed is not None

        response = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"title": "Updated title", "priority": "high"},
        )

        assert response.status_code == 200, response.text
        assert response.json()["title"] == "Updated title"
        assert response.json()["priority"] == "high"
        assert response.json()["dispatchClaim"] == claimed["dispatchClaim"]


def test_assigned_task_rejects_run_assignment_override(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": "sbx_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["claude", "codex"],
                "capabilities": ["task-workspaces", "workspace-scope", "thread-workspaces", PROJECT_CAPABILITY],
                "status": "ready",
            },
            headers={"Authorization": "Bearer ui_token"},
        )
        assert registered.status_code == 200
        assigned = _create_agent(
            client, ALICE, executor_kind="codex", node_id="sbx_alice"
        )
        override = _create_agent(
            client, ALICE, executor_kind="claude", node_id="sbx_alice"
        )
        project = project_for_agents(client.app.state.project_store, ALICE, [assigned, override])
        task = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Use the assigned agent",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": assigned["id"],
            },
        ).json()
        _login(client, "alice")
        mark_task_ready(client, task)

        started = client.post(
            f"/api/v1/tasks/{task['id']}/runs",
            json={"assignments": [{"agentId": override["id"]}]},
        )

        assert started.status_code == 409
        assert started.json()["detail"] == "task_assignment_override"
        commands = client.get(
            "/api/v1/daemon-nodes/sbx_alice/commands",
            headers={"Authorization": "Bearer node_token"},
        )
        assert commands.status_code == 200
        assert commands.json()["commands"] == []


def test_task_rejects_invalid_due_date(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)

        response = client.post(
            "/api/v1/tasks", json={"title": "Bad date", "dueDate": "06/30/2026"}
        )

        assert response.status_code == 400
        assert "YYYY-MM-DD" in response.json()["detail"]

        invalid_status = client.post(
            "/api/v1/tasks", json={"title": "Bad status", "status": "queued-ish"}
        )
        assert invalid_status.status_code == 400

        # A task can enter Ready only after it has been created in Backlog.
        assigned_without_agent = client.post(
            "/api/v1/tasks", json={"title": "Missing agent", "status": "assigned"}
        )
        assert assigned_without_agent.status_code == 400
        assert assigned_without_agent.json()["detail"] == "New tasks must enter Backlog."


def test_task_rejects_invalid_routine_fields(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")

        for field in ("routineType", "routineCadence", "routineNextRunDate", "routineEnabled"):
            legacy = client.post(
                "/api/v1/tasks",
                json={"computerId": computer_for_automation(client), "title": "Legacy routine", "isRoutine": True, field: "daily"},
            )
            assert legacy.status_code == 400
            assert field in legacy.json()["detail"]

        invalid_state = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client), "title": "Bad state", "isRoutine": True, "routineState": "yes"},
        )
        assert invalid_state.status_code == 400
        assert "routineState" in invalid_state.json()["detail"]

        invalid_flag = client.post(
            "/api/v1/tasks",
            json={"title": "Bad flag", "isRoutine": "yes"},
        )
        assert invalid_flag.status_code == 400
        assert "isRoutine" in invalid_flag.json()["detail"]

        _login(client, "alice")
        active_without_target = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client),
                "title": "Never assigned",
                "assigneeUserId": ALICE,
                "isRoutine": True,
                "routineTriggers": DAILY_TRIGGERS,
                "routineState": "active",
            },
        )
        assert active_without_target.status_code == 400


def test_clearing_a_legacy_ready_intake_issue_returns_it_to_backlog(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        # Clearing only returns work to Backlog outside a project, which is now
        # an intake issue made Ready before intake existed. In a project the
        # roster would still run it, so it stays Ready there.
        task = client.app.state.task_store.create_task(
            {
                "title": "Requeue me",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgent": "codex",
                "assignedAgentId": agent["id"],
                "status": "assigned",
            }
        )

        _login(client, "alice")
        cleared = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={
                "status": "assigned",
                "assignedAgentId": None,
                "assignedTeamId": None,
            },
        )

        assert cleared.status_code == 200
        assert cleared.json()["status"] == "backlog"
        assert "assignedAgent" not in cleared.json()
        assert "assignedAgentId" not in cleared.json()
        assert "assignedTeamId" not in cleared.json()


def test_retrying_blocked_task_revalidates_unchanged_team(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        task = client.post("/api/v1/tasks", json={"title": "Retry stale team"}).json()
        missing_team_id = "bfb532f7-c185-404c-8648-18188433b9a5"
        client.app.state.task_store.set_task_team_assignment(
            task["id"], missing_team_id
        )
        client.app.state.task_store.update_task(task["id"], {"status": "blocked"})

        retried = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"assignedTeamId": missing_team_id, "status": "assigned"},
        )

        assert retried.status_code == 404
        assert retried.json()["detail"] == "Team not found."
        unchanged = client.get(f"/api/v1/tasks/{task['id']}").json()
        assert unchanged["status"] == "blocked"


def test_active_task_assignment_cannot_change(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        first = _create_agent(client, ALICE, executor_kind="codex")
        second = _create_agent(client, ALICE, executor_kind="claude")
        project = project_for_agents(client.app.state.project_store, ALICE, [first, second])
        task = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "ownerUserId": ALICE,
                "title": "Already running",
                "assigneeUserId": ALICE,
                "assignedAgentId": first["id"],
                "createSession": True,
            },
        ).json()
        session_id = task["linkedSessionIds"][0]
        client.app.state.session_store.append_event(
            session_id,
            {
                "id": "20000000-0000-4000-8000-000000000001",
                "type": "session.status",
                "sessionId": session_id,
                "timestamp": "2026-07-30T00:00:00.000Z",
                "status": "running",
                "phase": "assigned",
            },
        )

        _login(client, "alice")
        reassigned = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"assignedAgentId": second["id"]},
        )

        assert reassigned.status_code == 409
        assert reassigned.json()["detail"] == "task_execution_active"
        unchanged = client.get(f"/api/v1/tasks/{task['id']}").json()
        assert unchanged["assignedAgentId"] == first["id"]


def test_pickup_rejects_terminal_tasks_without_creating_a_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])
        task = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "ownerUserId": ALICE,
                "title": "Already done",
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
                "status": "backlog",
            },
        ).json()

        client.app.state.task_store.update_task(task["id"], {"status": "done"})
        _login(client, "alice")
        pickup = client.post(
            f"/api/v1/tasks/{task['id']}/pickups",
            json={"agentId": agent["id"]},
        )

        assert pickup.status_code == 409
        assert pickup.json()["detail"] == "task_not_dispatchable"
        assert (
            client.get(f"/api/v1/tasks/{task['id']}").json()["linkedSessionIds"] == []
        )


def test_task_delete_hides_task_from_list_and_get(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")

        created = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, ALICE),
                "title": "Delete me",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "isRoutine": True,
                "routineTriggers": DAILY_TRIGGERS,
                "routineState": "paused",
            },
        )
        assert created.status_code == 201
        task_id = created.json()["id"]

        _login(client, "alice")
        deleted = client.delete(f"/api/v1/tasks/{task_id}")
        assert deleted.status_code == 200
        assert deleted.json()["outcome"] == "deleted"
        assert deleted.json()["task"]["deletedAt"]
        admin_user_id = client.get("/api/v1/auth/me").json()["user"]["userId"]
        assert deleted.json()["task"]["deletedByUserId"] == admin_user_id

        again = client.delete(f"/api/v1/tasks/{task_id}")
        assert again.status_code == 200
        assert again.json()["outcome"] == "already_deleted"
        assert again.json()["task"]["deletedAt"] == deleted.json()["task"]["deletedAt"]

        listed = client.get("/api/v1/tasks")
        assert listed.status_code == 200
        assert all(task["id"] != task_id for task in listed.json()["tasks"])
        assert client.get(f"/api/v1/tasks/{task_id}").status_code == 404

        missing = client.delete("/api/v1/tasks/11111111-1111-4111-8111-111111111111")
        assert missing.status_code == 404


def test_task_delete_requires_owner(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        _create_account(client, "bob", user_id="bob")
        task = client.post(
            "/api/v1/tasks",
            json={
                "title": "Owned by Alice",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        ).json()

        _login(client, "bob")
        forbidden = client.delete(f"/api/v1/tasks/{task['id']}")
        assert forbidden.status_code == 403
        assert forbidden.json()["detail"] == "task_delete_forbidden"

        _login(client, "alice")
        deleted = client.delete(f"/api/v1/tasks/{task['id']}")
        assert deleted.status_code == 200
        assert deleted.json()["outcome"] == "deleted"
        assert deleted.json()["task"]["deletedByUserId"] == ALICE


def test_task_delete_rejects_active_dispatch_and_linked_thread(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        _create_account(client, "alice", user_id="alice")
        agent = _create_agent(client, ALICE)
        project = project_for_agents(client.app.state.project_store, ALICE, [agent])
        dispatching = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Dispatching",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": agent["id"],
            },
        ).json()
        _login(client, "alice")
        mark_task_ready(client, dispatching)
        claimed = client.app.state.task_store.claim_task_for_dispatch(
            dispatching["id"], "codex"
        )
        assert claimed is not None

        claim_delete = client.delete(f"/api/v1/tasks/{dispatching['id']}")
        assert claim_delete.status_code == 409
        assert claim_delete.json()["detail"] == "task_execution_active"

        running = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Already running",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        ).json()
        session = client.app.state.session_store.create_session(
            {
                "workspacePath": root,
                "taskGoal": "Run linked work",
                "participants": ["human", "codex"],
                "ownerUserId": ALICE,
            }
        )
        client.app.state.task_store.link_session(running["id"], session["id"])
        create_run_request_on_node(client.app.state.registry.daemon_store, {
            "nodeId": "sbx_alice", "sessionId": session["id"],
            "taskGoal": "Active linked work", "assignments": [], "state": {},
        })

        session_delete = client.delete(f"/api/v1/tasks/{running['id']}")
        assert session_delete.status_code == 409
        assert session_delete.json()["detail"] == "task_execution_active"


def test_blocked_dispatch_reports_the_recorded_failure_not_progress(
    monkeypatch,
) -> None:
    """A held claim after a failed dispatch must not read as work in progress.

    An unclassified failure keeps its claim on purpose, so the retry used to be
    told "dispatch in progress" for a dispatch that had already failed and
    created no thread — sending the operator looking for a thread that does not
    exist. The recorded outcome is what they need instead.
    """
    from relay.tasks.dispatch_outcome import _unclaimable_dispatch

    failed = {
        "status": "assigned",
        "isRoutine": False,
        "dispatchOutcome": {
            "state": "queued",
            "code": "agent_offline",
            "message": "Agent Black Panther has no eligible runtime placement.",
        },
    }
    blocked = _unclaimable_dispatch(failed, "claude")
    assert blocked["code"] == "agent_offline"
    assert "no thread was created" in blocked["message"]
    assert "Black Panther" in blocked["message"]

    running = {"status": "assigned", "isRoutine": False}
    assert _unclaimable_dispatch(running, "claude")["code"] == "dispatch_in_progress"

    routine = {"status": "assigned", "isRoutine": True}
    assert (
        _unclaimable_dispatch(routine, "claude")["code"] == "routine_not_dispatchable"
    )

    mismatched = {"status": "assigned", "isRoutine": False, "assignedAgent": "codex"}
    assert _unclaimable_dispatch(mismatched, "claude")["code"] == "agent_mismatch"

    backlog = {"status": "backlog", "isRoutine": False}
    assert _unclaimable_dispatch(backlog, "claude")["code"] == "task_not_assigned"


@pytest.mark.parametrize("active", [False, True, "reserved"])
def test_routine_delete_cascades_all_occurrence_threads(monkeypatch, active) -> None:
    from relay.persistence.events import relay_event

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        routine = client.post("/api/v1/tasks", json={"computerId": computer_for_automation(client),
            "title": "Routine cleanup", "isRoutine": True,
            "routineTriggers": DAILY_TRIGGERS, "routineState": "paused",
        }).json()
        tasks = client.app.state.task_store
        sessions = client.app.state.session_store
        tasks.update_task(routine["id"], {"routineState": "active", "assignedAgent": "codex", "assignedAgentId": "agent_test"})
        occurrences = [tasks.create_triggered_occurrence(routine["id"], run_date=day, trigger_kind="manual", depth=0, context="")
                       for day in ["2026-09-18", "2026-09-19"]]
        linked = []
        for index, task in enumerate([routine, *occurrences]):
            session = sessions.create_session({
                "workspacePath": root, "taskGoal": "Routine run",
                "participants": ["human", "codex"], "ownerUserId": client.app.state.auth_store.resolve_user_id("admin"),
            })
            if active is not True or index != 2:
                sessions.append_event(session["id"], relay_event(
                    "session.completed", session["id"], {"outcome": "Done"}))
            if active is True and index == 2:
                create_run_request_on_node(client.app.state.registry.daemon_store, {
                    "nodeId": "sbx_admin", "sessionId": session["id"],
                    "taskGoal": "Active occurrence", "assignments": [], "state": {},
                })
            tasks.link_session(task["id"], session["id"])
            linked.append(session["id"])
        unrelated = sessions.create_session({
            "workspacePath": root, "taskGoal": "Keep me",
            "participants": ["human"], "ownerUserId": client.app.state.auth_store.resolve_user_id("admin"),
        })
        if active == "reserved":
            # Fail on the last thread after earlier deletes to prove rollback.
            blocked_id = sorted(linked)[-1]
            checks = {}

            def execution_status(session):
                session_id = session["id"]
                checks[session_id] = checks.get(session_id, 0) + 1
                # Preflight and task tombstone checks pass; the final thread
                # check fails after earlier thread tombstones were written.
                return {"canDelete": session_id != blocked_id or checks[session_id] < 3}

            monkeypatch.setattr(client.app.state.execution_lifecycle, "status", execution_status)
        with monkeypatch.context() as guard:
            guard.setattr(sessions, "get_session", lambda *_: pytest.fail("Deletion loaded a Thread transcript"))
            response = client.delete(f"/api/v1/tasks/{routine['id']}")
        assert response.status_code == (409 if active else 200)
        for session_id in linked:
            assert client.get(f"/api/v1/threads/{session_id}").status_code == (200 if active else 404)
        assert client.get(f"/api/v1/threads/{unrelated['id']}").status_code == 200
        for task in [routine, *occurrences]:
            assert client.get(f"/api/v1/tasks/{task['id']}").status_code == (200 if active else 404)
        if not active:
            assert client.delete(f"/api/v1/tasks/{routine['id']}").json()["outcome"] == "already_deleted"


@pytest.mark.parametrize("routine", [False, True])
def test_task_delete_deletes_its_threads(monkeypatch, routine) -> None:
    from relay.persistence.events import relay_event

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        task = client.post("/api/v1/tasks", json={
            "title": "Work cleanup",
            **({"computerId": computer_for_automation(client), "isRoutine": True, "routineTriggers": DAILY_TRIGGERS,
                "routineState": "paused"} if routine else {}),
        }).json()
        other = client.post("/api/v1/tasks", json={"title": "Still here"}).json()
        tasks = client.app.state.task_store
        sessions = client.app.state.session_store

        def thread(goal: str) -> str:
            session = sessions.create_session({
                "workspacePath": root, "taskGoal": goal,
                "participants": ["human", "codex"], "ownerUserId": client.app.state.auth_store.resolve_user_id("admin"),
            })
            sessions.append_event(session["id"], relay_event(
                "session.completed", session["id"], {"outcome": "Done"}))
            return session["id"]

        rounds = [thread("Round one"), thread("Round two")]
        for session_id in rounds:
            tasks.link_session(task["id"], session_id)
        # The other task keeps the shared activity.
        shared = thread("Shared round")
        tasks.link_session(task["id"], shared)
        tasks.link_session(other["id"], shared)
        unrelated = thread("Plain chat")

        response = client.delete(f"/api/v1/tasks/{task['id']}")

        assert response.status_code == 200
        for session_id in rounds:
            assert client.get(f"/api/v1/threads/{session_id}").status_code == 404
        assert client.get(f"/api/v1/threads/{shared}").status_code == 200
        assert client.get(f"/api/v1/threads/{unrelated}").status_code == 200
        preserved = client.get(f"/api/v1/tasks/{other['id']}")
        assert preserved.status_code == 200
        assert preserved.json()["linkedSessionIds"] == [shared]
        assert preserved.json()["status"] == other["status"]
        assert client.get(f"/api/v1/tasks/{task['id']}").status_code == 404
        assert client.delete(f"/api/v1/tasks/{task['id']}").json()["outcome"] == "already_deleted"


@pytest.mark.parametrize("routine", [False, True])
def test_task_delete_rollback_preserves_artifact_snapshots(monkeypatch, routine) -> None:
    from blob_fakes import MemoryBlobStore
    from relay.persistence.events import relay_event

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        task = client.post("/api/v1/tasks", json={
            "title": "Atomic cleanup",
            **({"computerId": computer_for_automation(client), "isRoutine": True, "routineTriggers": DAILY_TRIGGERS,
                "routineState": "paused"} if routine else {}),
        }).json()
        sessions = client.app.state.session_store
        blobs = MemoryBlobStore()
        sessions.blob_store = blobs
        ids = []
        for index in range(2):
            session = sessions.create_session({
                "workspacePath": root, "taskGoal": f"Round {index}",
                "participants": ["human"], "ownerUserId": client.app.state.auth_store.resolve_user_id("admin"),
            })
            sessions.append_event(session["id"], relay_event(
                "session.completed", session["id"], {"outcome": "Done"}))
            client.app.state.task_store.link_session(task["id"], session["id"])
            ids.append(session["id"])
        ids.sort()
        artifact, _ = sessions.index_workspace_artifact(ids[0], {
            "id": "22222222-2222-4222-8222-222222222222",
            "createdAt": "2026-10-14T00:00:00.000Z",
            "kind": "workspace_file", "title": "result.txt",
            "path": "/workspace/result.txt", "workspaceRelativePath": "result.txt",
        }, b"saved result")
        checks = {}

        def status(session):
            sid = session["id"]
            checks[sid] = checks.get(sid, 0) + 1
            # Routine preflight adds one check before the task's write guard.
            return {"canDelete": sid != ids[-1] or checks[sid] < (3 if routine else 2)}

        monkeypatch.setattr(client.app.state.execution_lifecycle, "status", status)
        response = client.delete(f"/api/v1/tasks/{task['id']}")
        assert response.status_code == 409
        assert client.get(f"/api/v1/tasks/{task['id']}").status_code == 200
        for sid in ids:
            assert client.get(f"/api/v1/threads/{sid}").status_code == 200
        assert sessions.purge_due_artifact_snapshots(retention_days=0) == 0
        assert sessions.read_artifact_content(ids[0], artifact["id"]) == b"saved result"
        monkeypatch.setattr(client.app.state.execution_lifecycle, "status", lambda _: {"canDelete": True})
        assert client.delete(f"/api/v1/tasks/{task['id']}").status_code == 200
        for sid in ids:
            assert client.get(f"/api/v1/threads/{sid}").status_code == 404
        assert sessions.purge_due_artifact_snapshots(retention_days=366) == 0
        assert list(blobs.blobs.values()) == [b"saved result"]
        assert sessions.purge_due_artifact_snapshots(retention_days=0) == len(ids)
        assert blobs.blobs == {}


@pytest.mark.parametrize("routine", [False, True])
@pytest.mark.parametrize("session_status", ["created", "waiting_for_human", "completed"])
@pytest.mark.parametrize("reserved", [False, True])
def test_task_delete_uses_execution_truth(monkeypatch, routine, session_status, reserved) -> None:
    from relay.persistence.events import relay_event

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        payload = {"title": "Delete idle work"}
        if routine:
            payload.update(computerId=computer_for_automation(client), isRoutine=True, routineTriggers=DAILY_TRIGGERS, routineState="paused")
        task = client.post("/api/v1/tasks", json=payload).json()
        tasks = client.app.state.task_store
        if routine:
            tasks.update_task(task["id"], {"routineState": "active", "assignedAgent": "codex", "assignedAgentId": "agent_test"})
        linked_task = tasks.create_triggered_occurrence(task["id"], run_date="2026-09-21", trigger_kind="manual", depth=0, context="") if routine else task
        sessions = client.app.state.session_store
        session = sessions.create_session({
            "workspacePath": root, "taskGoal": "Linked work",
            "participants": ["human", "codex"], "ownerUserId": client.app.state.auth_store.resolve_user_id("admin"),
        })
        if session_status != "created":
            sessions.append_event(session["id"], relay_event(
                "session.status", session["id"], {"status": session_status, "phase": session_status}))
        tasks.link_session(linked_task["id"], session["id"])
        if reserved:
            create_run_request_on_node(client.app.state.registry.daemon_store, {
                "nodeId": "sbx_admin", "sessionId": session["id"],
                "taskGoal": "Pending execution", "assignments": [], "state": {},
            })
        execution = client.get(f"/api/v1/threads/{session['id']}/execution").json()
        assert execution["canDelete"] is (not reserved)
        response = client.delete(f"/api/v1/tasks/{task['id']}")
        assert response.status_code == (409 if reserved else 200), response.text
        assert client.get(f"/api/v1/tasks/{task['id']}").status_code == (200 if reserved else 404)
        assert client.get(f"/api/v1/threads/{session['id']}").status_code == (
            200 if reserved else 404)
