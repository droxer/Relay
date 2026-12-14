from __future__ import annotations

from task_setup import mark_task_ready
from automation_helpers import WEEKLY_TRIGGERS

import asyncio
from tempfile import TemporaryDirectory

import pytest
from fastapi.testclient import TestClient
from relay.app import create_app
from relay.core.role_charters import role_charter
from relay.core.computer_identity import computer_id
from user_ids import user_id

ALICE = user_id("alice")


def _bootstrap(client: TestClient) -> None:
    assert (
        client.post(
            "/api/v1/auth/bootstrap",
            json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"},
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v1/admin/users",
            json={
                "userId": "alice",
                "username": "alice",
                "email": "alice@example.com", "password": "userpass",
                "displayName": "Alice",
            },
        ).status_code
        == 201
    )


def _register_computer(
    app,
    node_id: str,
    machine_id: str,
    *,
    project_workspaces: bool = True,
    workspace_read_shared: bool = False,
) -> dict:
    return app.state.registry.register(
        {
            "sandboxId": node_id,
            "userId": ALICE,
            "token": f"token_{node_id}",
            "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"],
            "capabilities": [
                "workspace-scope", "thread-workspaces",
                *(["project-workspaces"] if project_workspaces else []),
                *(["workspace-read-shared"] if workspace_read_shared else []),
            ],
            "status": "ready",
            "workspacePath": "/workspace/relay",
            "workspaceId": machine_id,
        }
    )


def _agent(client: TestClient, app, node: dict, name: str, executor: str, *, role: str = "implementer") -> dict:
    # Declaring an agent whose computer is already live auto-places it, so no
    # separate placement call is needed here.
    response = client.post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": ALICE,
            "displayName": name,
            "executorKind": executor,
            "defaultRole": role,
            "computerId": computer_id(node),
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["agent"]


def _login_alice(client: TestClient) -> None:
    assert client.post("/api/v1/auth/logout").status_code == 200
    assert (
        client.post(
            "/api/v1/auth/login",
            json={"username": "alice", "password": "userpass"},
        ).status_code
        == 200
    )


def test_project_summary_defers_context_to_detail(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_summary", "summary-machine")
    _login_alice(client)
    context = ("Keep project conventions in the context editor. " * 50).strip()
    created = client.post("/api/v1/projects", json={
        "name": "Project directory", "context": context, "daemonNodeId": node["id"], "members": [],
    })
    assert created.status_code == 201, created.text
    project = created.json()["project"]
    summaries = client.get("/api/v1/projects?view=summary")
    assert summaries.status_code == 200
    summary, = summaries.json()["projects"]
    assert summary["id"] == project["id"]
    assert summary["version"] == project["version"]
    assert summary["contextSummary"] == {"suggestionCount": 0}
    assert "context" not in summary
    assert len(summaries.content) < len(context)
    assert client.get("/api/v1/projects").json()["projects"][0]["context"] == context
    assert client.get(f"/api/v1/projects/{project['id']}").json()["project"]["context"] == context


@pytest.mark.parametrize(("proposal", "proposed_task_count"), [
    (None, None),
    ({"tasks": []}, 0),
    ({"tasks": [{"title": "Review the release", "description": "Detailed proposal"}, {"title": "Publish the release"}]}, 2),
])
def test_project_directory_defers_member_contracts_and_setup_proposals(
    monkeypatch, tmp_path, proposal, proposed_task_count,
) -> None:
    from sqlalchemy import event

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_directory", "directory-machine")
    agent = _agent(client, app, node, "Directory engineer", "codex")
    _login_alice(client)
    assert client.patch(f"/api/v1/agents/{agent['id']}", json={"roleLevel": "senior"}).status_code == 200
    created = client.post("/api/v1/projects", json={
        "name": "Directory", "context": "Full context", "description": "Full description", "goal": "Full goal",
        "daemonNodeId": node["id"], "leadAgentId": agent["id"], "members": [{
            "agentId": agent["id"], "role": "implementer", "roleLevel": "senior", "enabled": True,
            "responsibilities": "Write the release plan", "instructions": "Private instructions",
        }],
    })
    assert created.status_code == 201, created.text
    project = created.json()["project"]
    setup = {
        "state": "proposed", "mode": "plan", "agentId": agent["id"], "threadId": "setup-thread",
        "startedAt": project["createdAt"], "intent": "Draft the release",
        "proposal": proposal,
    }
    project = app.state.project_store.update_project(project["id"], {"setup": setup}, expected_version=project["version"])
    path = "/api/v1/projects?view=directory"
    statements = []

    def capture(_conn, _cursor, statement, *_args):
        statements.append(statement)

    engine = app.state.project_store.engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        result = client.get(path)
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert result.status_code == 200
    assert not any(statement.startswith("SELECT projects.snapshot \n") for statement in statements)
    row, = result.json()["projects"]
    assert row["view"] == "directory"
    assert row["id"] == project["id"] and row["version"] == project["version"]
    assert row["leadAgentId"] == agent["id"]
    assert row["members"] == [{
        "agentId": agent["id"], "role": "implementer", "roleLevel": "senior", "enabled": True, "projectManager": True,
    }]
    assert row["setupSummary"] == {
        "state": "proposed", "mode": "plan", "threadId": "setup-thread", "hasProposal": proposal is not None,
        **({"proposedTaskCount": proposed_task_count} if proposed_task_count is not None else {}),
    }
    assert "contextSummary" not in row
    assert not {"context", "goal", "description", "setup"} & row.keys()
    index_path = "/api/v1/projects?view=index"
    index = client.get(index_path)
    assert index.json() == {"projects": [{
        "id": project["id"], "name": project["name"], "version": project["version"],
        "enabled": True, "memberCount": 1,
    }]}
    assert client.get(index_path, headers={"If-None-Match": index.headers["etag"]}).status_code == 304
    assert TestClient(app).get(index_path, headers={"If-None-Match": index.headers["etag"]}).status_code == 401
    unchanged = client.get(path, headers={"If-None-Match": result.headers["etag"]})
    assert unchanged.status_code == 304 and not unchanged.content
    detail_path = f"/api/v1/projects/{project['id']}"
    assert client.get(f"{detail_path}?view=directory").json() == {"project": row}
    detail = client.get(detail_path)
    assert detail.headers["cache-control"] == "no-store"
    assert detail.json()["project"] == project
    assert client.get(detail_path, headers={"If-None-Match": detail.headers["etag"]}).status_code == 304
    assert "Private instructions" in client.get("/api/v1/projects?view=summary").text
    assert TestClient(app).get(detail_path, headers={"If-None-Match": detail.headers["etag"]}).status_code == 401


def test_project_roster_reads_the_current_agent_profile(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_profile", "profile-machine")
    agent_id = _agent(client, app, node, "Architect", "codex", role="planner")["id"]
    _login_alice(client)
    profile_path = f"/api/v1/agents/{agent_id}"
    assert client.patch(profile_path, json={"roleLevel": "senior"}).status_code == 200
    response = client.post("/api/v1/projects", json={
        "name": "Agent profile", "daemonNodeId": node["id"], "leadAgentId": agent_id,
        "members": [{"agentId": agent_id, "responsibilities": "Plan", "instructions": "Check scope"}],
    })
    assert response.status_code == 201, response.text
    project = response.json()["project"]
    member, = project["members"]
    assert (member["role"], member["roleLevel"]) == ("planner", "senior")
    path = f"/api/v1/projects/{project['id']}"
    # An older snapshot can still carry a role and level selected in this Project.
    app.state.project_store.update_project(project["id"], {
        "members": [{**member, "role": "devops", "roleLevel": "junior"}],
    }, expected_version=project["version"])
    previous = client.get(path)
    assert previous.json()["project"]["members"] == [member]
    assert client.patch(profile_path, json={"defaultRole": "reviewer", "roleLevel": None}).status_code == 200
    current = client.get(path, headers={"If-None-Match": previous.headers["etag"]})
    assert current.status_code == 200
    saved = current.json()["project"]
    assert saved["version"] == previous.json()["project"]["version"]
    expected = {key: value for key, value in member.items() if key != "roleLevel"}
    assert saved["members"] == [{**expected, "role": "reviewer", "responsibilities": role_charter("reviewer")}]
    assert saved["members"][0]["instructions"] == "Plan\n\nCheck scope"
    for url in (f"{path}?view=directory", "/api/v1/projects?view=directory", "/api/v1/projects?view=summary"):
        data = client.get(url).json()
        projected, = (data["projects"][0] if "projects" in data else data["project"])["members"]
        assert projected["role"] == "reviewer" and "roleLevel" not in projected


def test_added_agent_inherits_profile_responsibilities_without_instructions(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_inherit", "inherit-machine")
    agent_id = _agent(client, app, node, "Architect", "codex", role="planner")["id"]
    _login_alice(client)
    project = client.post("/api/v1/projects", json={
        "name": "Inherited role", "daemonNodeId": node["id"], "members": [],
    }).json()["project"]
    path = f"/api/v1/projects/{project['id']}"
    response = client.patch(path, json={
        "expectedVersion": project["version"], "leadAgentId": agent_id,
        "memberChange": {"op": "add", "agentId": agent_id, "fields": {"enabled": True}},
    })
    assert response.status_code == 200, response.text
    member, = response.json()["project"]["members"]
    assert member["responsibilities"] == role_charter("planner")
    assert "instructions" not in member
    assert client.patch(f"/api/v1/agents/{agent_id}", json={"defaultRole": "reviewer"}).status_code == 200
    current, = client.get(path).json()["project"]["members"]
    assert current["responsibilities"] == role_charter("reviewer")


def test_project_member_changes_preserve_the_rest_of_the_roster(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    node = _register_computer(app, "node_alice_member_patch", "member-patch-machine")
    lead = _agent(client, app, node, "Lead engineer", "codex")["id"]
    reviewer = _agent(client, app, node, "Reviewer", "codex", role="reviewer")["id"]
    new_member = _agent(client, app, node, "Builder", "codex")["id"]
    _login_alice(client)
    assert client.patch(f"/api/v1/agents/{new_member}", json={"roleLevel": "junior"}).status_code == 200
    created = client.post("/api/v1/projects", json={
        "name": "Member edits", "daemonNodeId": node["id"], "leadAgentId": lead,
        "members": [
            {"agentId": lead, "role": "implementer", "responsibilities": "Lead", "instructions": "Keep this"},
            {"agentId": reviewer, "role": "reviewer", "responsibilities": "Review", "instructions": "Retain this too"},
        ],
    })
    assert created.status_code == 201, created.text
    base = created.json()["project"]
    path = f"/api/v1/projects/{base['id']}"
    update = {"op": "update", "agentId": lead, "fields": {"instructions": "  Update the release plan  "}}
    response = client.patch(path, json={"expectedVersion": base["version"], "memberChange": update})
    assert response.status_code == 200, response.text
    edited = response.json()["project"]
    assert edited["members"][0] == {**base["members"][0], "instructions": "Update the release plan"}
    assert edited["members"][1] == base["members"][1]

    stale = client.patch(path, json={
        "expectedVersion": base["version"], "memberChange": {"op": "remove", "agentId": new_member},
    })
    assert stale.status_code == 409 and stale.json()["detail"] == "project_version_conflict"

    for invalid in (
        {"members": base["members"], "memberChange": update},
        {"memberChange": {**update, "fields": {"agentId": reviewer}}},
        {"memberChange": {"op": "add", "agentId": reviewer, "fields": {"role": "reviewer", "responsibilities": "Review"}}},
        {"memberChange": {"op": "update", "agentId": new_member, "fields": {"instructions": None}}},
        {"memberChange": {"op": "remove", "agentId": lead}},
    ):
        assert client.patch(path, json={"expectedVersion": edited["version"], **invalid}).status_code == 400
    assert client.get(path).json()["project"] == edited

    compact_path = f"{path}?view=member-update"
    added = client.patch(compact_path, json={
        "expectedVersion": edited["version"],
        "memberChange": {"op": "add", "agentId": new_member, "fields": {
            "instructions": "Run the tests",
        }},
    })
    assert added.status_code == 200, added.text
    after_add = client.get(path).json()["project"]
    receipt = added.json()["projectMemberUpdate"]
    assert receipt["baseVersion"] == edited["version"]
    assert receipt["version"] == after_add["version"]
    assert receipt["memberChanges"] == [{
        "op": "add", "agentId": new_member,
        "fields": {"role": "implementer", "roleLevel": "junior", "responsibilities": role_charter("implementer"),
                   "instructions": "Run the tests", "enabled": True},
    }]
    assert [member["agentId"] for member in after_add["members"]] == [lead, reviewer, new_member]
    assert after_add["members"][2]["roleLevel"] == "junior"
    promoted = client.patch(compact_path, json={
        "expectedVersion": after_add["version"],
        "memberChange": {"op": "update", "agentId": new_member, "fields": {"role": "tester", "roleLevel": "senior"}},
    })
    assert promoted.status_code == 200, promoted.text
    assert promoted.json()["projectMemberUpdate"]["memberChanges"] == []
    assert client.get(path).json()["project"]["members"] == after_add["members"]
    assert client.patch(f"/api/v1/agents/{new_member}", json={"roleLevel": "senior"}).status_code == 200
    after_promotion = client.get(path).json()["project"]
    assert after_promotion["members"] == [
        *after_add["members"][:2], {**after_add["members"][2], "roleLevel": "senior"},
    ]
    directory, = client.get("/api/v1/projects?view=directory").json()["projects"]
    assert [(member["agentId"], member.get("roleLevel")) for member in directory["members"]] == [
        (lead, None), (reviewer, None), (new_member, "senior"),
    ]

    removed = client.patch(compact_path, json={
        "expectedVersion": after_promotion["version"], "leadAgentId": new_member,
        "memberChange": {"op": "remove", "agentId": lead},
    })
    assert removed.status_code == 200, removed.text
    after_remove = client.get(path).json()["project"]
    assert after_remove["managerAgentId"] == after_remove["leadAgentId"] == new_member
    assert after_remove["members"] == [base["members"][1], {**after_promotion["members"][2], "projectManager": True}]
    assert removed.json()["projectMemberUpdate"]["memberChanges"] == [
        {"op": "remove", "agentId": lead},
        {"op": "update", "agentId": new_member, "fields": {"projectManager": True}},
    ]
    cleared = client.patch(compact_path, json={
        "expectedVersion": after_remove["version"],
        "memberChange": {"op": "update", "agentId": new_member, "fields": {"instructions": None, "roleLevel": None}},
    })
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["projectMemberUpdate"]["memberChanges"] == [
        {"op": "update", "agentId": new_member, "fields": {"instructions": None}},
    ]
    saved_member = client.get(path).json()["project"]["members"][1]
    assert "instructions" not in saved_member and saved_member["roleLevel"] == "senior"

    reassigned = client.patch(compact_path, json={
        "expectedVersion": cleared.json()["projectMemberUpdate"]["version"], "leadAgentId": reviewer,
    })
    assert reassigned.status_code == 200, reassigned.text
    assert reassigned.json()["projectMemberUpdate"]["memberChanges"] == [
        {"op": "update", "agentId": reviewer, "fields": {"projectManager": True}},
        {"op": "update", "agentId": new_member, "fields": {"projectManager": None}},
    ]


def test_user_creates_and_updates_computer_bound_project(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex", role="planner")
        reviewer = _agent(client, app, computer, "Reviewer", "claude", role="reviewer")
        _login_alice(client)

        created = client.post(
            "/api/v1/projects",
            json={
                "name": "Relay launch",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "拆解范围并验收交付",
                    },
                    {
                        "agentId": reviewer["id"],
                        "role": "reviewer",
                        "responsibilities": "审查风险与回归测试",
                        "instructions": "优先检查并发写入风险。",
                    },
                ],
            },
        )

        assert created.status_code == 201, created.text
        project = created.json()["project"]
        assert project["ownerUserId"] == ALICE
        assert project["computerId"] == f"device:{ALICE}:machine-a"
        assert project["workspaceLayout"] == "project"
        assert project["workspaceSubpath"] == f"projects/{project['id']}"
        assert project["leadAgentId"] == lead["id"]
        assert project["version"] == 1
        assert project["members"][1] == {
            "agentId": reviewer["id"],
            "role": "reviewer",
            "responsibilities": role_charter("reviewer"),
            "instructions": "审查风险与回归测试\n\n优先检查并发写入风险。",
            "enabled": True,
        }

        listed = client.get("/api/v1/projects")
        assert listed.status_code == 200
        assert [item["id"] for item in listed.json()["projects"]] == [project["id"]]

        updated = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={
                "name": "Relay GA",
                "expectedVersion": 1,
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "implementer",
                        "responsibilities": "完成实现与交付",
                    }
                ],
                "leadAgentId": lead["id"],
            },
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["project"]["version"] == 2
        assert updated.json()["project"]["name"] == "Relay GA"
        assert len(updated.json()["project"]["members"]) == 1

        stale = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={"name": "Stale", "expectedVersion": 1},
        )
        assert stale.status_code == 409
        assert stale.json()["detail"] == "project_version_conflict"


def test_project_description_is_optional_trimmed_and_editable(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        _login_alice(client)

        bare = client.post(
            "/api/v1/projects",
            json={"name": "No brief", "daemonNodeId": computer["id"], "members": []},
        )
        assert bare.status_code == 201, bare.text
        assert bare.json()["project"]["description"] == ""

        created = client.post(
            "/api/v1/projects",
            json={
                "name": "Relay launch",
                "description": "  Ship the GA release.  ",
                "daemonNodeId": computer["id"],
                "members": [],
            },
        )
        assert created.status_code == 201, created.text
        project = created.json()["project"]
        assert project["description"] == "Ship the GA release."

        updated = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={"description": "Ship GA, then harden.", "expectedVersion": 1},
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["project"]["description"] == "Ship GA, then harden."
        assert updated.json()["project"]["name"] == "Relay launch"

        invalid = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={"description": 42, "expectedVersion": 2},
        )
        assert invalid.status_code == 400
        assert invalid.json()["detail"] == "project_description_invalid"

        too_long = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={"description": "x" * 4_001, "expectedVersion": 2},
        )
        assert too_long.status_code == 400
        assert too_long.json()["detail"] == "project_description_too_long"


def test_concurrent_project_archive_maps_stale_update_to_conflict(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Concurrent project",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]
        original_update = app.state.project_store.update_project

        def archive_before_update(project_id, patch, *, expected_version):
            app.state.project_store.archive_project(
                project_id, expected_version=expected_version
            )
            return original_update(
                project_id, patch, expected_version=expected_version
            )

        monkeypatch.setattr(
            app.state.project_store, "update_project", archive_before_update
        )

        response = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={"name": "Too late", "expectedVersion": 1},
        )

        assert response.status_code == 409
        assert response.json()["detail"] == "project_version_conflict"


def test_project_rejects_member_on_another_computer(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer_a = _register_computer(app, "node_alice_a", "machine-a")
        computer_b = _register_computer(app, "node_alice_b", "machine-b")
        lead = _agent(client, app, computer_a, "Lead", "codex")
        remote = _agent(client, app, computer_b, "Remote reviewer", "claude")
        _login_alice(client)

        response = client.post(
            "/api/v1/projects",
            json={
                "name": "Invalid project",
                "daemonNodeId": computer_a["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    },
                    {
                        "agentId": remote["id"],
                        "role": "reviewer",
                        "responsibilities": "Review",
                    },
                ],
            },
        )

        assert response.status_code == 400
        assert response.json()["detail"] == "project_member_computer_mismatch"


def test_project_rejects_incompatible_computer_and_inactive_agent(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        legacy = _register_computer(
            app, "node_alice_legacy", "machine-legacy", project_workspaces=False
        )
        current = _register_computer(app, "node_alice_current", "machine-current")
        lead = _agent(client, app, current, "Lead", "codex")
        _login_alice(client)

        payload = {
            "name": "Guarded project",
            "leadAgentId": lead["id"],
            "members": [
                {
                    "agentId": lead["id"],
                    "role": "planner",
                    "responsibilities": "Plan",
                }
            ],
        }
        unsupported = client.post(
            "/api/v1/projects",
            json={**payload, "daemonNodeId": legacy["id"]},
        )
        assert unsupported.status_code == 400
        assert unsupported.json()["detail"] == "project_workspace_unsupported"

        placement = app.state.agent_placement_store.list_placements(
            agent_id=lead["id"]
        )[0]
        app.state.agent_placement_store.update_placement(
            placement["id"], {"desiredState": "draining"}
        )
        inactive = client.post(
            "/api/v1/projects",
            json={**payload, "daemonNodeId": current["id"]},
        )
        assert inactive.status_code == 400
        assert inactive.json()["detail"] == "project_member_computer_mismatch"


def test_project_update_revalidates_legacy_placements(monkeypatch) -> None:
    """Placements recorded before they carried a stable computerId only know
    their daemon node. Updates must resolve the computer's current node (the
    way create does) or the roster of every pre-computerId project becomes
    impossible to edit — even re-saving the unchanged members used to return
    project_member_computer_mismatch."""
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_legacy_update", "machine-legacy-update")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)

        created = client.post(
            "/api/v1/projects",
            json={
                "name": "Legacy roster",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        )
        assert created.status_code == 201, created.text
        project = created.json()["project"]

        # Placements recorded before they carried a stable computerId only
        # know their daemon node — simulate that view of the world.
        original_list = app.state.agent_placement_store.list_placements

        def legacy_list(*args, **kwargs):
            return [
                {**record, "computerId": None}
                for record in original_list(*args, **kwargs)
            ]

        monkeypatch.setattr(
            app.state.agent_placement_store, "list_placements", legacy_list
        )

        updated = client.patch(
            f"/api/v1/projects/{project['id']}",
            json={
                "expectedVersion": project["version"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan and coordinate",
                    }
                ],
            },
        )

        assert updated.status_code == 200, updated.text
        assert (
            updated.json()["project"]["members"][0]["instructions"]
            == "Plan and coordinate"
        )


def test_project_bounds_and_member_deletion_guard(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)

        invalid = client.post(
            "/api/v1/projects",
            json={
                "name": "x" * 121,
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        )
        assert invalid.status_code == 400

        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Protected roster",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]

        incompatible = client.get(
            f"/api/v1/projects/{project['id']}/workspace/files"
        )
        assert incompatible.status_code == 503
        assert incompatible.json()["detail"] == {"reason": "placement-unavailable"}

        client.post("/api/v1/auth/logout")
        assert (
            client.post(
                "/api/v1/auth/login",
                json={"username": "admin", "password": "kestrel-vault-7719"},
            ).status_code
            == 200
        )
        blocked = client.delete(f"/api/v1/admin/agents/{lead['id']}")
        assert blocked.status_code == 409
        assert "active project" in blocked.json()["detail"]

        client.post("/api/v1/auth/logout")
        assert (
            client.post(
                "/api/v1/auth/login",
                json={"username": "alice", "password": "userpass"},
            ).status_code
            == 200
        )
        archived = client.post(f"/api/v1/projects/{project['id']}/archive?expectedVersion=1")
        assert archived.status_code == 200
        listed = client.get("/api/v1/projects").json()["projects"]
        assert listed[0]["archivedAt"]


@pytest.mark.parametrize("archive_first", [True, False])
def test_user_delete_requires_archival_and_preserves_history(
    monkeypatch, archive_first,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Deletion guard",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]
        if archive_first:
            archived = client.post(
                f"/api/v1/projects/{project['id']}/archive?expectedVersion=1"
            )
            assert archived.status_code == 200, archived.text
        client.post("/api/v1/auth/logout")
        assert (
            client.post(
                "/api/v1/auth/login",
                json={"username": "admin", "password": "kestrel-vault-7719"},
            ).status_code
            == 200
        )

        deleted = client.delete(f"/api/v1/admin/users/{ALICE}")

        assert deleted.status_code == (200 if archive_first else 409), deleted.text
        saved_project = app.state.project_store.get_project(project["id"])
        assert bool(saved_project.get("archivedAt")) is archive_first
        assert saved_project["members"] == project["members"]
        assert bool(app.state.agent_store.get_agent(lead["id"]).get("deletedAt")) is archive_first
        users = client.get("/api/v1/admin/users").json()["users"]
        assert any(user["id"] == ALICE for user in users) is not archive_first


def test_project_routes_are_owner_scoped(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Private",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]

        client.post("/api/v1/auth/logout")
        assert (
            client.post(
                "/api/v1/admin/users",
                json={
                    "userId": "bob",
                    "username": "bob",
                    "email": "bob@example.com", "password": "userpass",
                    "displayName": "Bob",
                },
            ).status_code
            == 401
        )
        # Create Bob as admin, then verify the user routes do not disclose Alice.
        assert (
            client.post(
                "/api/v1/auth/login",
                json={"username": "admin", "password": "kestrel-vault-7719"},
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/api/v1/admin/users",
                json={
                    "userId": "bob",
                    "username": "bob",
                    "email": "bob@example.com", "password": "userpass",
                    "displayName": "Bob",
                },
            ).status_code
            == 201
        )
        client.post("/api/v1/auth/logout")
        assert (
            client.post(
                "/api/v1/auth/login",
                json={"username": "bob", "password": "userpass"},
            ).status_code
            == 200
        )

        assert client.get("/api/v1/projects").json()["projects"] == []
        assert client.get(f"/api/v1/projects/{project['id']}").status_code == 403
        assert (
            client.get(f"/api/v1/projects/{project['id']}/workspace/files").status_code
            == 403
        )
        assert (
            client.get(f"/api/v1/workspace/brief?projectId={project['id']}").status_code
            == 403
        )
        assert (
            client.patch(
                f"/api/v1/projects/{project['id']}",
                json={"name": "Stolen", "expectedVersion": 1},
            ).status_code
            == 403
        )


def test_project_task_creates_project_scoped_thread(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Shared workspace",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "implementer",
                        "responsibilities": "Build",
                    }
                ],
            },
        ).json()["project"]

        created = client.post(
            "/api/v1/tasks",
            json={
                "title": "Implement project navigation",
                "projectId": project["id"],
                "createSession": True,
            },
        )

        assert created.status_code == 201, created.text
        task = created.json()
        assert task["projectId"] == project["id"]
        assert len(task["linkedSessionIds"]) == 1
        session = client.get(f"/api/v1/threads/{task['linkedSessionIds'][0]}")
        assert session.status_code == 200, session.text
        thread = session.json()
        assert thread["projectId"] == project["id"]
        assert thread["workspaceLayout"] == "project"
        assert thread["workspaceSubpath"] == project["workspaceSubpath"]
        assert thread["computerId"] == project["computerId"]


def test_project_thread_and_task_reject_assignment_overrides(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        outsider = _agent(client, app, computer, "Outsider", "claude")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Fixed roster",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]
        override = [{"agent": "claude", "agentId": outsider["id"]}]

        thread = client.post(
            "/api/v1/threads",
            json={
                "taskGoal": "Bypass the roster",
                "projectId": project["id"],
                "assignments": override,
            },
        )
        task = client.post(
            "/api/v1/tasks",
            json={
                "title": "Bypass the roster",
                "projectId": project["id"],
                "createSession": True,
                "assignments": override,
            },
        )

        assert thread.status_code == 400
        assert thread.json()["detail"] == "project_assignment_override_unsupported"
        assert task.status_code == 400
        assert task.json()["detail"] == "project_assignment_override_unsupported"
        assert app.state.task_store.list_tasks() == []



def _project(client: TestClient, computer: dict, lead: dict, name: str = "Shared") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={
            "name": name,
            "daemonNodeId": computer["id"],
            "leadAgentId": lead["id"],
            "members": [
                {
                    "agentId": lead["id"],
                    "role": "planner",
                    "responsibilities": "Plan",
                }
            ],
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _team(client: TestClient, lead: dict, *members: dict, name: str = "Crew") -> dict:
    response = client.post(
        "/api/v1/teams",
        json={
            "name": name,
            "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], *(member["id"] for member in members)],
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["team"]


def test_project_task_accepts_a_project_agent_and_refuses_a_team(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        neighbour = _agent(client, app, computer, "Neighbour", "claude")
        _login_alice(client)
        project = _project(client, computer, neighbour)
        team = _team(client, neighbour, name="Neighbours")
        task_id = client.post(
            "/api/v1/tasks",
            json={"title": "Shared machine task", "projectId": project["id"]},
        ).json()["id"]

        patched = client.patch(
            f"/api/v1/tasks/{task_id}", json={"assignedAgentId": neighbour["id"]}
        )
        assigned_team = client.put(
            f"/api/v1/tasks/{task_id}/assignment", json={"teamId": team["id"]}
        )
        created_for_team = client.post(
            "/api/v1/tasks",
            json={
                "title": "Team on the project computer",
                "projectId": project["id"],
                "assignedTeamId": team["id"],
            },
        )

        assert patched.status_code == 200, patched.text
        assert patched.json()["assignedAgentId"] == neighbour["id"]
        # Project work never names a Team, even one on the project's Computer.
        assert assigned_team.status_code == 400, assigned_team.text
        assert assigned_team.json()["detail"] == "project_team_assignment_forbidden"
        assert created_for_team.status_code == 400, created_for_team.text
        assert created_for_team.json()["detail"] == "project_team_assignment_forbidden"


def test_project_task_rejects_a_foreign_agent_and_a_team(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer_a = _register_computer(app, "node_alice_a", "machine-a")
        computer_b = _register_computer(app, "node_alice_b", "machine-b")
        lead = _agent(client, app, computer_a, "Lead", "codex")
        stranger = _agent(client, app, computer_b, "Stranger", "claude")
        _login_alice(client)
        project = _project(client, computer_a, lead)
        # The team API refuses a split roster now; a legacy split team can
        # still exist in storage, and project admission must keep refusing it.
        split_team = app.state.team_store.create_team(
            lead["supervisorUserId"],
            {
                "name": "Split",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], stranger["id"]],
            },
        )
        task_id = client.post(
            "/api/v1/tasks",
            json={"title": "Pinned task", "projectId": project["id"]},
        ).json()["id"]

        patch_stranger = client.patch(
            f"/api/v1/tasks/{task_id}", json={"assignedAgentId": stranger["id"]}
        )
        assign_split = client.put(
            f"/api/v1/tasks/{task_id}/assignment", json={"teamId": split_team["id"]}
        )
        create_split = client.post(
            "/api/v1/tasks",
            json={
                "title": "Split team",
                "projectId": project["id"],
                "assignedTeamId": split_team["id"],
            },
        )

        assert patch_stranger.status_code == 400
        assert patch_stranger.json()["detail"] == "project_agent_off_computer"
        # A Team is refused before its roster can be judged: no Team is a
        # Project Task assignment at all.
        assert assign_split.status_code == 400
        assert assign_split.json()["detail"] == "project_team_assignment_forbidden"
        assert create_split.status_code == 400
        assert create_split.json()["detail"] == "project_team_assignment_forbidden"


def test_project_task_assigned_to_a_member_dispatches_that_agent(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        neighbour = _agent(client, app, computer, "Neighbour", "claude")
        _login_alice(client)
        project = _project(client, computer, neighbour)
        task = client.post(
            "/api/v1/tasks",
            json={
                "title": "Neighbour task",
                "projectId": project["id"],
                "assignedAgentId": neighbour["id"],
            },
        ).json()

        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202, started.text
        assert started.json()["dispatch"]["state"] == "started"
        [command] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert command["workspaceSubpath"] == project["workspaceSubpath"]
        assert command["logicalAgentId"] == neighbour["id"]


def test_project_thread_rejects_another_computer(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer_a = _register_computer(app, "node_alice_a", "machine-a")
        computer_b = _register_computer(app, "node_alice_b", "machine-b")
        lead = _agent(client, app, computer_a, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Pinned",
                "daemonNodeId": computer_a["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]

        response = client.post(
            "/api/v1/threads",
            json={
                "taskGoal": "Wrong computer",
                "projectId": project["id"],
                "daemonNodeId": computer_b["id"],
            },
        )

        assert response.status_code == 409
        assert response.json()["detail"] == "project_computer_mismatch"


@pytest.mark.parametrize("role", ["planner", "operations"])
def test_project_task_dispatch_compiles_member_role_and_responsibilities(monkeypatch, role) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex", role="implementer")
        reviewer = _agent(client, app, computer, "Reviewer", "claude", role="reviewer")
        _login_alice(client)
        created = client.post(
            "/api/v1/projects",
            json={
                "name": "Dispatch roles",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "implementer",
                        "roleLevel": "junior",
                        "responsibilities": "先定义边界与实现顺序",
                        "instructions": "不要直接跳过计划阶段。",
                    },
                    {
                        "agentId": reviewer["id"],
                        "role": "reviewer",
                        "responsibilities": "最后审查风险与回归",
                    },
                ],
            },
        )
        assert created.status_code == 201, created.text
        project = created.json()["project"]
        profile_path = f"/api/v1/agents/{lead['id']}"
        assert client.patch(profile_path, json={"defaultRole": role, "roleLevel": "senior"}).status_code == 200
        task = client.post(
            "/api/v1/tasks",
            json={"title": "Ship project", "projectId": project["id"]},
        ).json()

        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202, started.text
        result = started.json()
        assert result["dispatch"]["state"] == "started"
        assert result["session"]["projectId"] == project["id"]
        assert result["session"]["workspaceLayout"] == "project"
        assert client.patch(profile_path, json={"defaultRole": "tester", "roleLevel": None}).status_code == 200
        [command] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert command["workspaceSubpath"] == project["workspaceSubpath"]
        assert command["logicalAgentId"] == lead["id"]
        assert command["role"] == role
        app.state.registry.handle_event(
            computer["id"],
            {
                "type": "run.executing", "commandId": command["id"], "sessionId": command["sessionId"],
                "runId": command["runId"], "agent": command["agent"], "leaseId": command["leaseId"],
            },
            f"token_{computer['id']}",
        )
        [run] = app.state.session_store.get_session(result["session"]["id"])["agentRuns"]
        assert (run["role"], run["roleLevel"]) == (role, "senior")
        assert "先定义边界与实现顺序" in command["state"]["assignment_brief"]
        assert "不要直接跳过计划阶段" in command["state"]["assignment_brief"]


def test_project_dispatch_fails_closed_after_incompatible_daemon_replacement(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Replacement guard",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "implementer",
                        "responsibilities": "Build",
                    }
                ],
            },
        ).json()["project"]
        task = client.post(
            "/api/v1/tasks",
            json={"title": "Do not run on legacy daemon", "projectId": project["id"]},
        ).json()
        app.state.registry.register(
            {
                "sandboxId": computer["id"],
                "userId": ALICE,
                "token": f"token_{computer['id']}",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
                "workspacePath": "/workspace/relay",
                "workspaceId": "machine-a",
            }
        )

        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202, started.text
        assert started.json()["session"] is None
        assert started.json()["dispatch"]["state"] == "queued"
        assert started.json()["dispatch"]["code"] == "project_computer_offline"
        assert started.json()["task"]["status"] != "running"


def test_manual_project_routine_dispatches_project_roster(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Routine project",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "implementer",
                        "responsibilities": "Build",
                    }
                ],
            },
        ).json()["project"]
        routine = client.post(
            "/api/v1/tasks",
            json={
                "title": "Weekly project report",
                "projectId": project["id"],
                "isRoutine": True,
                "routineState": "active",
                "routineTriggers": WEEKLY_TRIGGERS,
            },
        )
        assert routine.status_code == 201, routine.text

        started = client.post(f"/api/v1/tasks/{routine.json()['id']}/runs", json={})

        assert started.status_code == 202, started.text
        assert started.json()["dispatch"]["state"] == "started"
        assert started.json()["task"]["sourceRoutineId"] == routine.json()["id"]
        assert started.json()["task"]["projectId"] == project["id"]
        assert started.json()["session"]["projectId"] == project["id"]
        [command] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert command["logicalAgentId"] == lead["id"]
        assert command["workspaceSubpath"] == project["workspaceSubpath"]


def test_scheduler_dispatches_assigned_project_task(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex", role="planner")
        reviewer = _agent(client, app, computer, "Reviewer", "claude", role="reviewer")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Scheduled project",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan delivery",
                    },
                    {
                        "agentId": reviewer["id"],
                        "role": "reviewer",
                        "responsibilities": "Review delivery",
                    },
                ],
            },
        ).json()["project"]
        task_response = client.post(
            "/api/v1/tasks",
            json={
                "title": "Scheduled project work",
                "projectId": project["id"],
            },
        )
        assert task_response.status_code == 201, task_response.text
        mark_task_ready(client, task_response.json())

        tick = asyncio.run(app.state.task_scheduler.tick())

        assert tick.dispatched == 1
        task = app.state.task_store.get_task(task_response.json()["id"])
        assert task["status"] == "assigned"
        session = app.state.session_store.get_session(task["linkedSessionIds"][0])
        assert session["projectId"] == project["id"]
        [command] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert command["workspaceLayout"] == "project"
        assert command["workspaceSubpath"] == project["workspaceSubpath"]
        assert command["logicalAgentId"] == lead["id"]
        assert command["role"] == "planner"


def test_project_room_run_expands_fixed_roster(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        reviewer = _agent(client, app, computer, "Reviewer", "claude")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Project room run",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "implementer",
                        "responsibilities": "Build the change",
                    },
                    {
                        "agentId": reviewer["id"],
                        "role": "reviewer",
                        "responsibilities": "Review the change",
                    },
                ],
            },
        ).json()["project"]

        response = client.post(
            "/api/v1/agent-runs",
            json={"taskGoal": "Deliver the feature", "projectId": project["id"]},
        )

        assert response.status_code == 202, response.text
        session = response.json()
        assert session["projectId"] == project["id"]
        assert session["participantAgentIds"] == [lead["id"], reviewer["id"]]
        manifest = session["collaborationRounds"][0]
        assert manifest["projectSnapshot"]["projectId"] == project["id"]
        assert [item["agentId"] for item in manifest["assignments"]] == [
            lead["id"],
            reviewer["id"],
            lead["id"],
        ]
        assert manifest["assignments"][-1]["synthesizer"] is True
        assert not manifest["assignments"][-1].get("coordinator")
        [command] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert command["workspaceSubpath"] == project["workspaceSubpath"]
        assert command["logicalAgentId"] == lead["id"]


def test_project_room_rejects_malformed_assignment_instead_of_running_everyone(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Strict room",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]

        response = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "Do not fail open",
                "projectId": project["id"],
                "assignments": [{}],
            },
        )

        assert response.status_code == 400
        assert response.json()["detail"] == "project_assignment_invalid"
        assert (
            app.state.registry.take_commands(
                computer["id"], f"token_{computer['id']}"
            )
            == []
        )


def test_project_workspace_browses_persistent_root_without_thread(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(
            app,
            "node_alice_a",
            "machine-a",
            workspace_read_shared=True,
        )
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        project = client.post(
            "/api/v1/projects",
            json={
                "name": "Persistent room",
                "daemonNodeId": computer["id"],
                "leadAgentId": lead["id"],
                "members": [
                    {
                        "agentId": lead["id"],
                        "role": "planner",
                        "responsibilities": "Plan",
                    }
                ],
            },
        ).json()["project"]
        commands: list[dict] = []

        async def dispatch(_ctx, node, command):
            assert node["id"] == computer["id"]
            commands.append(command)
            if command["type"] == "workspace.list":
                return {
                    "type": "workspace.listing",
                    "path": "notes",
                    "exists": True,
                    "entries": [
                        {
                            "name": "brief.md",
                            "path": "notes/brief.md",
                            "kind": "file",
                            "bytes": 5,
                        }
                    ],
                }
            if command["path"] == "assets/logo.png":
                return {
                    "type": "workspace.file",
                    "path": "assets/logo.png",
                    "bytes": 3,
                    "isBinary": True,
                    "truncated": True,
                    "contentBase64": "AAEC",
                }
            return {
                "type": "workspace.file",
                "path": "notes/brief.md",
                "bytes": 5,
                "isBinary": False,
                "truncated": False,
                "contentBase64": "aGVsbG8=",
            }

        monkeypatch.setattr(
            "relay.api.projects.projects.dispatch_workspace_command", dispatch
        )

        listing = client.get(
            f"/api/v1/projects/{project['id']}/workspace/files?path=notes"
        )
        preview = client.get(
            f"/api/v1/projects/{project['id']}/workspace/file?path=notes/brief.md"
        )
        binary = client.get(
            f"/api/v1/projects/{project['id']}/workspace/file?path=assets/logo.png"
        )

        assert listing.status_code == 200, listing.text
        assert listing.json()["projectId"] == project["id"]
        assert listing.json()["source"] == "live"
        assert listing.json()["nodeId"] == computer["id"]
        assert listing.json()["path"] == "notes"
        assert listing.json()["entries"][0]["name"] == "brief.md"
        assert preview.status_code == 200, preview.text
        assert preview.json()["content"] == "hello"
        assert binary.status_code == 200, binary.text
        assert binary.json()["isBinary"] is True
        assert binary.json()["content"] is None
        assert binary.json()["contentBase64"] == "AAEC"
        assert binary.json()["truncated"] is True
        assert binary.json()["limitBytes"] == 256 * 1024
        assert all(isinstance(command["id"], str) and command["id"] for command in commands)
        assert [
            {key: value for key, value in command.items() if key != "id"}
            for command in commands
        ] == [
            {
                "type": "workspace.list",
                "sessionId": project["id"],
                "workspaceLayout": "project",
                "workspaceSubpath": project["workspaceSubpath"],
                "path": "notes",
            },
            {
                "type": "workspace.read",
                "sessionId": project["id"],
                "workspaceLayout": "project",
                "workspaceSubpath": project["workspaceSubpath"],
                "path": "notes/brief.md",
            },
            {
                "type": "workspace.read",
                "sessionId": project["id"],
                "workspaceLayout": "project",
                "workspaceSubpath": project["workspaceSubpath"],
                "path": "assets/logo.png",
            },
        ]


def test_project_workspace_and_brief_are_project_scoped(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(
            app,
            "node_alice_a",
            "machine-a",
            workspace_read_shared=True,
        )
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)

        def create_project(name: str) -> dict:
            return client.post(
                "/api/v1/projects",
                json={
                    "name": name,
                    "daemonNodeId": computer["id"],
                    "leadAgentId": lead["id"],
                    "members": [
                        {
                            "agentId": lead["id"],
                            "role": "planner",
                            "responsibilities": "Plan",
                        }
                    ],
                },
            ).json()["project"]

        project = create_project("Scoped room")
        other = create_project("Other room")
        session = app.state.session_store.create_session(
            {
                "ownerUserId": ALICE,
                "taskGoal": "Scoped thread",
                "workspacePath": "/workspace/relay",
                "projectId": project["id"],
                "workspaceLayout": "project",
                "workspaceSubpath": project["workspaceSubpath"],
                "computerId": project["computerId"],
            }
        )
        app.state.session_store.create_session(
            {
                "ownerUserId": ALICE,
                "taskGoal": "Other thread",
                "workspacePath": "/workspace/relay",
                "projectId": other["id"],
            }
        )
        task = app.state.task_store.create_task(
            {
                "ownerUserId": ALICE,
                "title": "Scoped task",
                "projectId": project["id"],
                "status": "assigned",
            }
        )
        app.state.task_store.create_task(
            {
                "ownerUserId": ALICE,
                "title": "Other task",
                "projectId": other["id"],
                "status": "assigned",
            }
        )

        brief = client.get(f"/api/v1/workspace/brief?projectId={project['id']}")

        assert brief.status_code == 200, brief.text
        body = brief.json()
        assert body["projectId"] == project["id"]
        assert [item["id"] for item in body["sessions"]] == [session["id"]]
        assert [item["id"] for item in body["tasks"]] == [task["id"]]
        assert [node["id"] for node in body["nodes"]] == [computer["id"]]
        assert (
            client.get(
                f"/api/v1/workspace/brief?projectId={project['id']}&teamId=team-x"
            ).status_code
            == 400
        )
        assert (
            client.get(
                f"/api/v1/projects/{project['id']}/workspace/file?path=../secret"
            ).status_code
            == 400
        )
        assert (
            client.get(
                "/api/v1/projects/00000000-0000-4000-8000-000000000000/workspace/files"
            ).status_code
            == 404
        )

        # The first-class project workspace is live-only.
        app.state.registry.delete(computer["id"])
        unavailable = client.get(f"/api/v1/projects/{project['id']}/workspace/files")
        assert unavailable.status_code == 503
        assert unavailable.json()["detail"] == {"reason": "placement-unavailable"}


def test_empty_project_can_add_and_remove_its_last_member(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_empty", "machine-empty")
        lead = _agent(client, app, computer, "Lead", "codex")
        _login_alice(client)
        created = client.post("/api/v1/projects", json={
            "name": "Empty project", "daemonNodeId": computer["id"], "managerAgentId": None,
            "leadAgentId": None, "members": [],
        })
        assert created.status_code == 201, created.text
        project = created.json()["project"]
        assert project["leadAgentId"] is None
        member = {
            "agentId": lead["id"], "role": "planner",
            "responsibilities": "Plan",
        }
        added = client.patch(f"/api/v1/projects/{project['id']}", json={
            "expectedVersion": 1, "members": [member], "leadAgentId": lead["id"],
        })
        assert added.status_code == 200, added.text
        cleared = client.patch(f"/api/v1/projects/{project['id']}", json={
            "expectedVersion": 2, "members": [],
        })
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["project"]["members"] == []
        assert cleared.json()["project"]["leadAgentId"] is None


def _finish_only_command(app, computer: dict) -> None:
    daemon = TestClient(app)
    auth = {"Authorization": f"Bearer token_{computer['id']}"}
    [command] = daemon.get(
        f"/api/v1/daemon-nodes/{computer['id']}/commands?leaseMode=explicit&leaseSeconds=10",
        headers=auth,
    ).json()["commands"]
    finished = daemon.post(
        f"/api/v1/daemon-nodes/{computer['id']}/events",
        json={
            "type": "run.completed", "commandId": command["id"], "leaseId": command["leaseId"],
            "sessionId": command["sessionId"], "runId": command["runId"],
            "agent": command["agent"], "exitCode": 0, "agentLog": "Done.",
            "roundResult": {"status": "done"},
        },
        headers=auth,
    )
    assert finished.status_code < 300, finished.text


@pytest.mark.parametrize("address", [False, True])
def test_project_task_thread_continues_with_its_assigned_member(
    monkeypatch, address
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        alex = _agent(client, app, computer, "Alex", "claude")
        _login_alice(client)
        created = client.post(
            "/api/v1/projects",
            json={"name": "Crew", "daemonNodeId": computer["id"],
                  "members": [{"agentId": alex["id"], "role": "implementer", "responsibilities": "Deliver"}],
                  "leadAgentId": alex["id"]},
        )
        assert created.status_code == 201, created.text
        project = created.json()["project"]
        task = client.post(
            "/api/v1/tasks",
            json={"title": "Do it", "projectId": project["id"], "assignedAgentId": alex["id"]},
        ).json()
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert started.status_code == 202, started.text
        session_id = started.json()["session"]["id"]
        _finish_only_command(app, computer)

        message = {"text": "One more thing", "intent": "accomplish"}
        if address:
            message["addressAgentIds"] = [alex["id"]]
        followed_up = client.post(f"/api/v1/threads/{session_id}/messages", json=message)

        assert followed_up.status_code == 202, followed_up.text
        [command] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert command["logicalAgentId"] == alex["id"]
        assert command["workspaceSubpath"] == project["workspaceSubpath"]


def test_project_thread_refuses_to_address_an_agent_on_another_computer(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer_a = _register_computer(app, "node_alice_a", "machine-a")
        computer_b = _register_computer(app, "node_alice_b", "machine-b")
        lead = _agent(client, app, computer_a, "Lead", "codex")
        stranger = _agent(client, app, computer_b, "Stranger", "claude")
        _login_alice(client)
        project = _project(client, computer_a, lead)
        task = client.post(
            "/api/v1/tasks", json={"title": "Plan it", "projectId": project["id"]}
        ).json()
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert started.status_code == 202, started.text
        _finish_only_command(app, computer_a)

        response = client.post(
            f"/api/v1/threads/{started.json()['session']['id']}/messages",
            json={
                "text": "@Stranger help",
                "intent": "accomplish",
                "addressAgentIds": [stranger["id"]],
            },
        )

        assert response.status_code == 400, response.text
        assert response.json()["detail"]["code"] == "project_agent_off_computer"


def test_answer_to_an_assigned_members_question_goes_back_to_that_agent(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        computer = _register_computer(app, "node_alice_a", "machine-a")
        alex = _agent(client, app, computer, "Alex", "claude")
        _login_alice(client)
        project = _project(client, computer, alex)
        task = client.post(
            "/api/v1/tasks",
            json={"title": "Ask first", "projectId": project["id"], "assignedAgentId": alex["id"]},
        ).json()
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert started.status_code == 202, started.text
        session_id = started.json()["session"]["id"]
        daemon = TestClient(app)
        auth = {"Authorization": f"Bearer token_{computer['id']}"}
        [command] = daemon.get(
            f"/api/v1/daemon-nodes/{computer['id']}/commands?leaseMode=explicit&leaseSeconds=10",
            headers=auth,
        ).json()["commands"]
        asked = daemon.post(
            f"/api/v1/daemon-nodes/{computer['id']}/events",
            json={
                "type": "run.completed", "commandId": command["id"], "leaseId": command["leaseId"],
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": command["agent"], "exitCode": 0, "agentLog": "Need input.",
                "roundResult": {"status": "blocked", "question": "Which database?"},
            },
            headers=auth,
        )
        assert asked.status_code < 300, asked.text
        waiting = client.get(f"/api/v1/tasks/{task['id']}").json()
        question_id = waiting["awaiting"]["questionId"]

        answered = client.post(
            f"/api/v1/threads/{session_id}/messages",
            json={"text": "Postgres", "intent": "accomplish", "questionId": question_id},
        )

        assert answered.status_code == 202, answered.text
        [resumed] = app.state.registry.take_commands(
            computer["id"], f"token_{computer['id']}"
        )
        assert resumed["logicalAgentId"] == alex["id"]
