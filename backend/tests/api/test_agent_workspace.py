from __future__ import annotations


from uuid import uuid4

from fastapi.testclient import TestClient
from sqlalchemy import insert
from relay.app import create_app
from relay.core.computer_identity import computer_id
from relay.persistence.daemon.rows import run_to_row
from relay.persistence.events import relay_event
from user_ids import user_id

ALICE = user_id("alice")
BOB = user_id("bob")


def _bootstrap(client: TestClient) -> None:
    assert (
        client.post(
            "/api/v1/auth/bootstrap",
            json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"},
        ).status_code
        == 200
    )


def _agent(client: TestClient) -> dict:
    assert (
        client.post(
            "/api/v1/admin/accounts",
            json={"username": "alice", "email": "alice@example.com", "password": "userpass", "userId": "alice"},
        ).status_code
        == 201
    )
    # An offline birth-certificate computer: enough to mint a computerId
    # without auto-placing the agent, so tests that build their own live
    # placement/node afterward see exactly the placements they create.
    node = client.app.state.registry.register(
        {
            "sandboxId": "offline_node_alice",
            "userId": ALICE,
            "workspaceId": "machine-alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", "thread-workspaces"],
            "status": "stopped",
        }
    )
    response = client.post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": ALICE,
            "displayName": "Builder",
            "executorKind": "codex",
            "defaultRole": "implementer",
            "computerId": computer_id(node),
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["agent"]


def test_workspace_brief_accepts_legacy_agent_user_id(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    agent = _agent(client)
    legacy_agent = {
        **agent,
        "userId": agent["supervisorUserId"],
    }
    legacy_agent.pop("supervisorUserId")
    get_agent = app.state.agent_store.get_agent
    monkeypatch.setattr(
        app.state.agent_store,
        "get_agent",
        lambda agent_id: (
            legacy_agent if agent_id == agent["id"] else get_agent(agent_id)
        ),
    )

    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200
    response = client.get(f"/api/v1/workspace/brief?agentId={agent['id']}")

    assert response.status_code == 200, response.text
    assert response.json()["userId"] == ALICE


def test_agent_workspace_brief_includes_owned_session_before_first_run(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    agent = _agent(client)
    session = app.state.session_store.create_session(
        {
            "workspacePath": "/workspace",
            "ownerUserId": ALICE,
            "ownerAgentId": agent["id"],
            "taskGoal": "queued work",
        }
    )

    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200
    response = client.get(f"/api/v1/workspace/brief?agentId={agent['id']}")

    assert response.status_code == 200, response.text
    sessions = response.json()["sessions"]
    assert len(sessions) == 1
    assert sessions[0]["id"] == session["id"]
    assert sessions[0]["ownerUserId"] == ALICE
    assert sessions[0]["ownerAgentId"] == agent["id"]
    assert sessions[0]["runCount"] == 0


def test_workspace_activity_pages_history_without_reloading_live_work(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    agent = _agent(client)
    store = app.state.session_store
    expected = [
        store.create_session({
            "workspacePath": "/workspace", "ownerUserId": ALICE, "ownerAgentId": agent["id"],
            "taskGoal": f"Thread {index}" + ("x" * 4096),
        })
        for index in range(43)
    ]
    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200
    path = f"/api/v1/workspace/brief?view=activity&agentId={agent['id']}"
    task = app.state.task_store.create_task({
        "ownerUserId": ALICE, "title": "Large linked Task", "description": "x" * 65536,
    })
    app.state.task_store.assign_task(task["id"], "codex", agent["id"])
    app.state.task_store.update_task(task["id"], {"status": "review"})
    compact = app.state.task_store.list_task_summaries(user_id=ALICE, limit=10, activity_view=True)
    assert "description" not in compact[0] and "lastActivity" not in compact[0]
    head = client.get(f"{path}&threadLimit=20")
    assert head.status_code == 200
    payload = head.json()
    assert payload["tasks"] == client.get(f"/api/v1/workspace/brief?agentId={agent['id']}").json()["tasks"]
    assert payload["tasks"][0]["id"] == task["id"]
    assert payload["tasks"][0]["isRoutine"] is False
    preview = client.get(f"{path}&threadLimit=20&relayPreview=1").json()["sessions"]
    assert len(preview[0]["taskGoal"]) == 512 and preview[0]["taskGoalTruncated"]
    assert len(payload["sessions"][0]["taskGoal"]) > 4096
    assert len(payload["sessions"]) == 20
    assert client.get(f"{path}&threadLimit=20", headers={"If-None-Match": head.headers["ETag"]}).status_code == 304

    def reject_live_read(*_args, **_kwargs):
        raise AssertionError("Older Thread pages do not fetch live runs or Tasks")

    monkeypatch.setattr(app.state.daemon_store, "list_workspace_active_runs", reject_live_read)
    monkeypatch.setattr(app.state.task_store, "list_task_summaries", reject_live_read)
    ids = [row["id"] for row in payload["sessions"]]
    while payload["nextThreadCursor"]:
        response = client.get(f"{path}&threadLimit=20&threadCursor={payload['nextThreadCursor']}")
        assert response.status_code == 200
        payload = response.json()
        assert set(payload) == {"sessions", "nextThreadCursor"}
        assert len(payload["sessions"]) <= 20
        ids.extend(row["id"] for row in payload["sessions"])
    assert ids == [row["id"] for row in sorted(expected, key=lambda row: (row["updatedAt"], row["id"]), reverse=True)]


def test_agent_workspace_brief_lists_every_thread_for_workspace_selection(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    agent = _agent(client)
    created_ids = {
        app.state.session_store.create_session(
            {
                "workspacePath": "/workspace",
                "ownerUserId": ALICE,
                "ownerAgentId": agent["id"],
                "taskGoal": f"thread {index}",
            }
        )["id"]
        for index in range(10)
    }

    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200
    brief_path = f"/api/v1/workspace/brief?agentId={agent['id']}"
    page = client.get(f"{brief_path}&threadLimit=4").raise_for_status().json()
    assert page["metrics"]["sessionCount"] == 10
    found = []
    while True:
        assert len(page["sessions"]) <= 4
        found.extend(session["id"] for session in page["sessions"])
        if not page["nextThreadCursor"]:
            break
        page = client.get(f"{brief_path}&threadLimit=4&threadCursor={page['nextThreadCursor']}").raise_for_status().json()
    assert len(found) == 10 and set(found) == created_ids

    app.state.session_store.create_session({
        "workspacePath": "/workspace", "ownerUserId": ALICE, "taskGoal": "Unrelated work",
    })
    participated_id = app.state.session_store.create_session({
        "workspacePath": "/workspace", "ownerUserId": ALICE, "taskGoal": "Joined later",
    })["id"]
    app.state.session_store.append_event(participated_id, relay_event("agent.started", participated_id, {
        "runId": "joined-run", "agent": "codex", "logicalAgentId": agent["id"],
    }))

    def reject_snapshot_read(**_kwargs):
        raise AssertionError("Activities needs Thread row fields only")

    monkeypatch.setattr(app.state.session_store, "list_session_snapshots", reject_snapshot_read)
    activity_path = f"/api/v1/workspace/brief?view=activity&agentId={agent['id']}"
    activity = client.get(activity_path)
    assert activity.status_code == 200
    payload = activity.json()
    assert set(payload) == {"activeRuns", "sessions", "tasks"}
    assert {session["id"] for session in payload["sessions"]} == created_ids | {participated_id}
    assert next(session for session in payload["sessions"] if session["id"] == participated_id)["runCount"] == 1
    assert set(payload["sessions"][0]) == {"id", "title", "taskGoal", "status", "runCount", "updatedAt"}
    full = client.get(brief_path).raise_for_status()
    assert len(activity.content) < len(full.content) // 2
    assert activity.headers["cache-control"] == "private, no-cache"
    headers = {"If-None-Match": activity.headers["etag"]}
    assert client.get(activity_path, headers=headers).status_code == 304
    assert TestClient(app).get(activity_path, headers=headers).status_code == 401
    app.state.session_store.append_event(participated_id, relay_event("session.renamed", participated_id, {
        "title": "Renamed after revalidation",
    }))
    changed = client.get(activity_path, headers=headers)
    assert changed.status_code == 200
    assert changed.headers["etag"] != activity.headers["etag"]


def test_workspace_activity_reads_only_owned_active_runs_without_fleet_monitor(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    agent = _agent(client)
    assert client.post("/api/v1/admin/accounts", json={
        "username": "bob", "email": "bob@example.com", "password": "userpass", "userId": "bob",
    }).status_code == 201
    owned = app.state.session_store.create_session({"ownerUserId": ALICE, "taskGoal": "Owned", "workspacePath": "/workspace"})
    other = app.state.session_store.create_session({"ownerUserId": BOB, "taskGoal": "Other", "workspacePath": "/workspace"})
    store = app.state.daemon_store
    with store.engine.begin() as conn:
        conn.execute(insert(store.runs), [run_to_row({
            "runId": run_id, "nodeId": "offline_node_alice", "sessionId": session["id"],
            "logicalAgentId": agent["id"], "agent": "codex", "taskGoal": session["taskGoal"],
            "status": "running", "startedAt": "2026-07-23T00:00:00Z",
        }) for run_id, session in (("owned", owned), ("other", other))])

    def reject_fleet_monitor():
        raise AssertionError("Activity should read scoped active runs directly")

    monkeypatch.setattr(app.state.registry, "monitor_nodes", reject_fleet_monitor)
    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200
    for scope in ("", f"&agentId={agent['id']}"):
        response = client.get(f"/api/v1/workspace/brief?view=activity{scope}")
        assert response.status_code == 200, response.text
        assert [run["sessionId"] for run in response.json()["activeRuns"]] == [owned["id"]]


def test_agent_workspace_brief_uses_authorized_placements_for_user(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    admin = TestClient(app)
    _bootstrap(admin)
    agent = _agent(admin)
    assert (
        admin.post(
            "/api/v1/admin/accounts",
            json={"username": "bob", "email": "bob@example.com", "password": "userpass", "userId": "bob"},
        ).status_code
        == 201
    )
    app.state.registry.register(
        {
            "sandboxId": "node_placed",
            "userId": BOB,
            "token": "placed_token",
            "nodeLocation": "user-device",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "status": "ready",
        }
    )
    app.state.registry.register(
        {
            "sandboxId": "node_same_user_unplaced",
            "userId": ALICE,
            "token": "unplaced_token",
            "nodeLocation": "user-device",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "status": "ready",
        }
    )
    app.state.agent_placement_store.create_placement(agent, "node_placed", {})

    alice = TestClient(app)
    assert (
        alice.post(
            "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
        ).status_code
        == 200
    )
    response = alice.get(f"/api/v1/workspace/brief?agentId={agent['id']}")

    assert response.status_code == 200, response.text
    assert [node["id"] for node in response.json()["nodes"]] == ["node_placed"]

    bob = TestClient(app)
    assert (
        bob.post(
            "/api/v1/auth/login", json={"username": "bob", "password": "userpass"}
        ).status_code
        == 200
    )
    assert bob.get(f"/api/v1/workspace/brief?agentId={agent['id']}").status_code == 403
    assert bob.get(f"/api/v1/workspace/brief?view=activity&agentId={agent['id']}").status_code == 403


def test_agent_workspace_brief_follows_current_runtime_for_computer(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    agent = _agent(client)
    old_runtime_id = str(uuid4())
    app.state.registry.register(
        {
            "sandboxId": old_runtime_id,
            "userId": ALICE,
            "workspaceId": "machine-1",
            "token": "old_token",
            "nodeLocation": "user-device",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "status": "ready",
        }
    )
    placed = client.post(
        f"/api/v1/admin/agents/{agent['id']}/placements",
        json={"daemonNodeId": old_runtime_id},
    )
    assert placed.status_code == 201, placed.text
    assert placed.json()["placement"]["computerId"] == f"device:{ALICE}:machine-1"
    app.state.registry.retire_deleted(old_runtime_id)
    replacement, _, token = app.state.registry.provision_pending(
        user_id=ALICE, workspace_path="/workspace", workspace_id="machine-1",
    )
    new_runtime_id = replacement["id"]
    assert new_runtime_id != old_runtime_id and token
    app.state.registry.register(
        {
            "sandboxId": new_runtime_id,
            "userId": ALICE,
            "workspaceId": "machine-1",
            "token": token,
            "nodeLocation": "user-device",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "status": "ready",
        }
    )

    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200
    response = client.get(f"/api/v1/workspace/brief?agentId={agent['id']}")

    assert response.status_code == 200, response.text
    assert [node["id"] for node in response.json()["nodes"]] == [new_runtime_id]
