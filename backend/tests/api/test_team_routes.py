from __future__ import annotations

from task_setup import mark_task_ready
from automation_helpers import computer_for_automation

import asyncio
from datetime import date
from tempfile import TemporaryDirectory

import pytest

from fastapi.testclient import TestClient
from sqlalchemy import insert, select, update
from relay.api.tasks import payloads as task_payloads
from relay.app import create_app
from relay.core.computer_identity import computer_id
from relay.persistence.daemon.rows import run_to_row

from automation_helpers import WEEKLY_TRIGGERS, fire_now
from issue_projects import PROJECT_CAPABILITY, project_for_team
from user_ids import user_id
from test_tasks import _setup_admin_client

ALICE = user_id("alice")
BOB = user_id("bob")
REQUESTER = user_id("requester")

# Projectless team execution is an automation's run. Its task, agents, and
# execution thread all belong to the same user.
ROUTINE_RUN = {"sourceRoutineId": "routine_nightly"}


def _routine_run(app, fields: dict) -> dict:
    return app.state.task_store.create_task({**ROUTINE_RUN, **fields})


def _bootstrap(client: TestClient) -> None:
    assert (
        client.post(
            "/api/v1/auth/bootstrap",
            json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"},
        ).status_code
        == 200
    )


def _user(client: TestClient, user_id: str) -> None:
    assert (
        _setup_admin_client(client).post(
            "/api/v1/admin/users",
            json={
                "userId": user_id,
                "username": user_id,
                "email": f"{user_id}@example.com", "password": "userpass",
                "displayName": user_id.title(),
            },
        ).status_code
        == 201
    )


def _mark_executing(app, node_id: str, command: dict) -> None:
    app.state.registry.handle_event(
        node_id,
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


def _successful_work_report(command):
    if not command.get("state", {}).get("work_result_required"):
        return {}
    work = {"status": "done", "evidence": ["Assigned contribution validated"]}
    candidates = command["state"].get("team_plan_candidates")
    if candidates:
        work["plan"] = [{
            "agentId": item["agentId"], "objective": item.get("responsibility") or "Implement assigned contribution",
            "acceptanceCriteria": ["Contribution satisfies task goal"], "expectedOutputs": ["Validated contribution"],
        } for item in candidates]
    return {"roundResult": {"status": "done", "work": work}}


def _finish_synthesis(app, node_id="node_alice") -> None:
    [command] = app.state.registry.take_commands(node_id, "node_token")
    _mark_executing(app, node_id, command)
    app.state.registry.handle_event(node_id, {
        "type": "run.completed", "commandId": command["id"], "sessionId": command["sessionId"],
        "runId": command["runId"], "agent": command["agent"], "exitCode": 0, "agentLog": "Team synthesis",
        **_successful_work_report(command),
    }, "node_token")


@pytest.mark.parametrize("outside_owner", [False, True])
def test_lead_plan_is_authorized_persisted_and_replay_safe(monkeypatch, outside_owner):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        builder = _agent(client, "alice", "Builder", "claude")
        app.state.registry.register({
            "sandboxId": "test_node_alice", "userId": ALICE, "workspaceId": "machine-alice",
            "token": "node_token", "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "round-result", "work-results"], "status": "ready",
        })
        response = _setup_admin_client(client).post("/api/v1/admin/teams", json={
            "ownerUserId": ALICE, "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], builder["id"]],
            "memberConfigs": {builder["id"]: {"role": "implementer", "responsibility": "API", "required": True}},
            "acceptanceCriteria": ["Existing clients remain compatible"],
        })
        assert response.status_code == 201
        team = app.state.team_store.update_team(response.json()["team"]["id"], {"collaborationStyle": "lead_led"})
        assert team["memberConfigs"][builder["id"]]["responsibility"] == "API"
        _login(client, "alice")
        started = client.post("/api/v1/agent-runs", json={"taskGoal": "Add reset API", "teamId": team["id"]})
        assert started.status_code == 202, started.text
        [command] = app.state.registry.take_commands("test_node_alice", "node_token")
        _mark_executing(app, "test_node_alice", command)
        assert command["state"]["team_plan_candidates"][0]["agentId"] == builder["id"]
        # Editing the live team cannot change the admitted round or its plan.
        changed = client.patch(f"/api/v1/teams/{team['id']}", json={"defaultWorkflowId": None})
        assert changed.status_code == 200, changed.text
        event = {
            "type": "run.completed", "commandId": command["id"], "sessionId": command["sessionId"],
            "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
            "roundResult": {"status": "continue", "work": {
                "status": "done", "evidence": ["Plan covers API and compatibility"],
                "plan": [{"agentId": "outside" if outside_owner else builder["id"],
                          "objective": "Implement POST /reset and tests", "acceptanceCriteria": ["Expired tokens rejected"],
                          "expectedOutputs": ["Endpoint and regression tests"]}],
            }},
        }
        app.state.registry.handle_event("test_node_alice", event, "node_token")
        app.state.registry.handle_event("test_node_alice", event, "node_token")
        session = app.state.session_store.get_session(command["sessionId"])
        plans = [e for e in session["events"] if e["type"] == "collaboration.round.started" and e["manifest"]["source"] == "lead_plan"]
        commands = app.state.registry.take_commands("test_node_alice", "node_token")
        if outside_owner:
            assert not plans
            assert not commands
            assert "authorized specialist" in session["finalOutcome"]
        else:
            assert len(plans) == 1
            assert plans[0]["manifest"]["style"] == "lead_led"
            assert plans[0]["manifest"]["teamSnapshot"]["collaborationStyle"] == "lead_led"
            assert plans[0]["manifest"]["workGraph"]["delegationPolicy"]["policy"] == "lead-plan-v1"
            assert len(commands) == 1
            assert commands[0]["logicalAgentId"] == builder["id"]
            assert "POST /reset" in commands[0]["state"]["assignment_brief"]
            assert commands[0]["state"]["work_acceptance_criteria"] == ["Existing clients remain compatible", "Expired tokens rejected"]
            assert commands[0]["delivery"]["roundId"] == plans[0]["manifest"]["roundId"]


@pytest.mark.parametrize("empty_plan", [False, True])
@pytest.mark.parametrize("lead_first", [False, True])
def test_addressed_lead_plan_runs_selected_work_then_synthesizes(monkeypatch, empty_plan, lead_first):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        builder = _agent(client, "alice", "Builder", "claude")
        reviewer = _agent(client, "alice", "Reviewer", "codex", role="reviewer")
        node_id = "test_node_alice"
        app.state.registry.register({
            "sandboxId": node_id, "userId": ALICE, "workspaceId": "machine-alice",
            "token": "node_token", "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "round-result", "work-results"], "status": "ready",
        })
        team = _setup_admin_client(client).post("/api/v1/admin/teams", json={
            "ownerUserId": ALICE, "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], builder["id"], reviewer["id"]],
            "memberConfigs": {builder["id"]: {"required": False}},
        }).json()["team"]
        _login(client, "alice")
        started = client.post("/api/v1/agent-runs", json={
            "taskGoal": "Establish the thread", "teamId": team["id"],
            "assignments": [{"agentId": lead["id"]}],
        })
        assert started.status_code == 202, started.text
        session_id = started.json()["id"]
        good = {"status": "done", "evidence": ["Acceptance checks passed"]}

        def finish(command, work):
            _mark_executing(app, node_id, command)
            app.state.registry.handle_event(node_id, {
                "type": "run.completed", "commandId": command["id"], "sessionId": session_id,
                "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
                "roundResult": {"status": "done", "work": work},
            }, "node_token")

        [initial] = app.state.registry.take_commands(node_id, "node_token")
        assert not initial["state"].get("team_plan_candidates")
        finish(initial, good)
        assert app.state.registry.take_commands(node_id, "node_token") == []
        addressed = [lead["id"], builder["id"]] if lead_first else [builder["id"], lead["id"]]
        response = client.post(f"/api/v1/threads/{session_id}/messages", json={
            "text": "Implement this together", "addressAgentIds": addressed,
        })
        assert response.status_code == 202, response.text
        [coordinator] = app.state.registry.take_commands(node_id, "node_token")
        assert coordinator["logicalAgentId"] == lead["id"]
        assert [item["agentId"] for item in coordinator["state"]["team_plan_candidates"]] == [builder["id"]]
        plan = [] if empty_plan else [{
            "agentId": builder["id"], "objective": "Implement POST /reset",
            "acceptanceCriteria": ["Expired tokens rejected"], "expectedOutputs": ["API and tests"],
        }]
        finish(coordinator, {**good, "plan": plan})
        planned_session = app.state.session_store.get_session(session_id)
        manifest = planned_session["collaborationRounds"][-1]
        assert manifest["source"] == "lead_plan", planned_session.get("finalOutcome")
        work = manifest["workGraph"]["items"]
        for index, item in enumerate(work):
            assert item["dependsOnWorkItemIds"] == [p["workItemId"] for p in work[:index]]
        for agent_id in ([lead["id"]] if empty_plan else [builder["id"], lead["id"]]):
            [command] = app.state.registry.take_commands(node_id, "node_token")
            assert command["logicalAgentId"] == agent_id
            finish(command, good)
        assert app.state.registry.take_commands(node_id, "node_token") == []
        completed = app.state.session_store.get_session(session_id)
        assert completed["status"] == "completed"
        assert "can't be accepted yet" not in completed["finalOutcome"]


def _agent(
    client: TestClient,
    handle: str,
    name: str,
    executor: str,
    *,
    place: bool = True,
    role: str = "implementer",
) -> dict:
    # Give this user's test computer a stable identity so agent creation
    # can find it. A pre-existing node (registered by the test itself, or by
    # an earlier _agent() call for the same user) keeps its status and
    # gains this executor in its supported set; otherwise a fresh offline node
    # is registered so creation succeeds without silently auto-placing the
    # agent (that would make the placement below a duplicate).
    node_id = f"test_node_{handle}"
    existing_node = client.app.state.registry.get(node_id)
    # supportedAgents is a registration-payload field only; the registry
    # never persists it on the stored node record (it's folded into the
    # "agents" status dict and then dropped). Reading it back off
    # `existing_node` is always empty, so re-registering here would silently
    # forget every runtime a prior call had already made ready. Read the
    # runtimes this node is actually ready for instead.
    existing_ready = {
        kind
        for kind, status_value in (existing_node or {}).get("agents", {}).items()
        if status_value == "ready"
    }
    node = client.app.state.registry.register(
        {
            "sandboxId": node_id,
            "userId": user_id(handle),
            "workspaceId": f"machine-{handle}",
            "token": "node_token",
            "workspacePath": f"/workspace/{handle}",
            "protocolVersion": 1,
            "supportedAgents": sorted(existing_ready | {executor}),
            "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "handoff-validation", "relay-thread-records", "agent-resume"],
            "status": (existing_node or {}).get("status", "stopped"),
        }
    )
    response = _setup_admin_client(client).post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": user_id(handle),
            "displayName": name,
            "executorKind": executor,
            "defaultRole": role,
            "computerId": computer_id(node),
        },
    )
    assert response.status_code == 201
    agent = response.json()["agent"]
    already_placed = client.app.state.agent_placement_store.list_placements(
        agent_id=agent["id"]
    )
    if place and not already_placed:
        # A placement names its computer, as the placement routes write one;
        # a project only admits agents it can see there.
        client.app.state.agent_placement_store.create_placement(
            agent, node_id, {"computerId": computer_id(node)}
        )
    return agent


def _login(client: TestClient, user_id: str) -> None:
    client.post("/api/v1/auth/logout")
    assert (
        client.post(
            "/api/v1/auth/login",
            json={"username": user_id, "password": "userpass"},
        ).status_code
        == 200
    )


def test_team_member_role_starts_from_agent_role_and_is_the_teams(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex", role="planner")
        builder = _agent(client, "alice", "Builder", "claude")
        checker = _agent(client, "alice", "Checker", "codex", role="reviewer")
        _login(client, "alice")
        created = client.post("/api/v1/teams", json={
            "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], builder["id"]],
            "memberConfigs": {builder["id"]: {"role": "tester", "responsibility": "Tests"}},
        })
        assert created.status_code == 201, created.text
        team = created.json()["team"]
        # A member joins with its own role unless the team names another.
        assert team["memberConfigs"][lead["id"]] == {"role": "planner"}
        assert team["memberConfigs"][builder["id"]] == {"role": "tester", "responsibility": "Tests"}

        added = client.patch(f"/api/v1/teams/{team['id']}", json={
            "memberAgentIds": [lead["id"], builder["id"], checker["id"]],
        })
        assert added.status_code == 200, added.text
        configs = added.json()["team"]["memberConfigs"]
        assert configs[checker["id"]] == {"role": "reviewer"}
        assert configs[builder["id"]]["role"] == "tester"

        # Changing the agent's own role leaves the team's choice alone.
        assert client.patch(
            f"/api/v1/agents/{checker['id']}", json={"defaultRole": "fixer"}
        ).status_code == 200
        again = next(
            item for item in client.get("/api/v1/teams").json()["teams"]
            if item["id"] == team["id"]
        )
        assert again["memberConfigs"][checker["id"]]["role"] == "reviewer"


def test_engineering_specialties_round_trip_in_agent_and_team_settings(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    client = TestClient(create_app(str(tmp_path)))
    _bootstrap(client)
    _user(client, "alice")
    engineer = _agent(client, "alice", "Engineer", "codex", role="frontend_engineer")["id"]
    _login(client, "alice")

    agent_path = f"/api/v1/agents/{engineer}"
    assert client.get(agent_path).json()["agent"]["defaultRole"] == "frontend_engineer"
    updated = client.patch(agent_path, json={"defaultRole": "backend_engineer", "roleLevel": "senior"})
    assert updated.status_code == 200, updated.text

    created = client.post("/api/v1/teams", json={
        "name": "Delivery", "leadAgentId": engineer, "memberAgentIds": [engineer],
    })
    assert created.status_code == 201, created.text
    team = created.json()["team"]
    assert team["memberConfigs"][engineer]["role"] == "backend_engineer"
    team_path = f"/api/v1/teams/{team['id']}"
    updated = client.patch(f"{team_path}/members/{engineer}", json={"role": "fullstack_engineer"})
    assert updated.status_code == 200, updated.text
    config = client.get(f"{team_path}?view=preview").json()["team"]["memberConfigs"][engineer]
    assert config["role"] == "fullstack_engineer"
    profile = client.get(agent_path).json()["agent"]
    assert (profile["defaultRole"], profile["roleLevel"]) == ("backend_engineer", "senior")


def test_team_member_contract_patch_preserves_other_writes(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex", role="planner")["id"]
        builder = _agent(client, "alice", "Builder", "claude")["id"]
        outsider = _agent(client, "alice", "Outsider", "codex")["id"]
        _login(client, "alice")
        response = client.post("/api/v1/teams", json={
            "name": "Contracts", "leadAgentId": lead, "memberAgentIds": [lead, builder],
            "memberConfigs": {builder: {"required": True, "expectedOutputs": ["Keep this contract"]}},
            "acceptanceCriteria": ["Keep the Team criteria"],
        })
        assert response.status_code == 201, response.text
        team = response.json()["team"]
        path = f"/api/v1/teams/{team['id']}"
        lead_path, builder_path = f"{path}/members/{lead}", f"{path}/members/{builder}"
        first = client.patch(lead_path, json={"responsibility": "  Own release quality  "})
        assert first.status_code == 200, first.text
        receipt = first.json()["teamMemberUpdate"]
        assert receipt == {
            "teamId": team["id"], "agentId": lead, "baseVersion": team["version"],
            "version": team["version"] + 1, "updatedAt": receipt["updatedAt"],
            "fields": {"responsibility": "Own release quality"},
        }
        second = client.patch(builder_path, json={"required": False, "participation": "on_request"})
        assert second.status_code == 200, second.text
        assert second.json()["teamMemberUpdate"]["baseVersion"] == receipt["version"]
        assert second.json()["teamMemberUpdate"]["fields"] == {"required": False, "participation": "on_request"}
        cleared = client.patch(builder_path, json={"expectedOutputs": None})
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["teamMemberUpdate"]["fields"] == {"expectedOutputs": None}
        for invalid in ({"role": None, "memberAgentIds": [lead]}, {"required": True}, {}):
            assert client.patch(builder_path, json=invalid).status_code == 400
        assert client.patch(f"{path}/members/{outsider}", json={"required": True}).status_code == 400
        saved = client.get(f"{path}?view=preview").json()["team"]
        assert saved["version"] == cleared.json()["teamMemberUpdate"]["version"]
        assert saved["memberConfigs"][lead] == {"role": "planner", "responsibility": "Own release quality"}
        assert saved["memberConfigs"][builder] == {"role": "implementer", "required": False, "participation": "on_request"}
        assert saved["acceptanceCriteria"] == team["acceptanceCriteria"]
        summary, = client.get("/api/v1/teams?view=summary").json()["teams"]
        assert summary["version"] == saved["version"]
        assert client.post("/api/v1/auth/logout").status_code == 200
        assert client.patch(builder_path, json={"required": True}).status_code == 401


def test_admin_and_user_manage_teams(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")

        created = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        )
        assert created.status_code == 201
        team = created.json()["team"]
        assert team["ownerUserId"] == ALICE
        assert "userId" not in team
        assert "supervisorUserId" not in team
        assert team["lead"]["displayName"] == "Lead"
        assert [member["availability"] for member in team["members"]] == [
            "offline",
            "offline",
        ]
        admin_renamed = _setup_admin_client(client).patch(
            f"/api/v1/admin/teams/{team['id']}",
            json={
                "name": "Delivery admin",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
                "enabled": True,
            },
        )
        assert admin_renamed.status_code == 200
        assert admin_renamed.json()["team"]["name"] == "Delivery admin"

        assert client.post("/api/v1/auth/logout").status_code == 200
        assert (
            client.post(
                "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
            ).status_code
            == 200
        )

        own = client.get("/api/v1/teams")
        assert own.status_code == 200
        assert own.json()["teams"][0]["id"] == team["id"]
        renamed = client.patch(
            f"/api/v1/teams/{team['id']}", json={"name": "Delivery crew"}
        )
        assert renamed.status_code == 200
        assert renamed.json()["team"]["name"] == "Delivery crew"


def test_team_collaboration_style_round_trips_through_the_api(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")

        assert client.post("/api/v1/auth/logout").status_code == 200
        assert (
            client.post(
                "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
            ).status_code
            == 200
        )

        fields = {
            "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], support["id"]],
        }
        refused = client.post("/api/v1/teams", json={**fields, "collaborationStyle": "build_review"})
        assert (refused.status_code, refused.json()["detail"]) == (400, "workflow_retired")
        created = client.post("/api/v1/teams", json=fields)
        assert created.status_code == 201
        team = client.app.state.team_store.update_team(created.json()["team"]["id"], {"collaborationStyle": "build_review"})

        solo_rejected = client.patch(
            f"/api/v1/teams/{team['id']}", json={"collaborationStyle": "solo"},
        )
        assert solo_rejected.status_code == 400

        rejected = client.patch(
            f"/api/v1/teams/{team['id']}",
            json={"collaborationStyle": "debate"},
        )
        assert rejected.status_code == 400
        assert (
            "collaborationStyle must be one of: build_review, pipeline, lead_led."
            in rejected.text
        )

        cleared = client.patch(
            f"/api/v1/teams/{team['id']}",
            json={"collaborationStyle": None},
        )
        assert cleared.status_code == 200
        assert "collaborationStyle" not in cleared.json()["team"]


def test_legacy_supervisor_owned_team_can_be_assigned_to_task(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Legacy delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]

        team_store = client.app.state.team_store
        with team_store.engine.begin() as conn:
            stored = conn.scalar(
                select(team_store.teams.c.snapshot).where(team_store.teams.c.id == team["id"])
            )
            legacy = {**stored, "supervisorUserId": stored["ownerUserId"]}
            legacy.pop("ownerUserId")
            conn.execute(
                update(team_store.teams)
                .where(team_store.teams.c.id == team["id"])
                .values(snapshot=legacy)
            )

        # Standalone work is computer-scoped: a Project Task may name only a
        # roster Agent or the Project's own Workflow, never an ordinary Team.
        created = client.post(
            "/api/v1/tasks",
            json={
                "computerId": lead["computerId"],
                "ownerUserId": ALICE,
                "title": "Legacy team task",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )

        assert created.status_code == 201, created.json()
        assert created.json()["assignedTeamId"] == team["id"]


def test_user_team_routes_cannot_access_another_user_team(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "bob")
        bob_lead = _agent(client, "bob", "Bob lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": BOB,
                "name": "Bob delivery",
                "leadAgentId": bob_lead["id"],
                "memberAgentIds": [bob_lead["id"]],
            },
        ).json()["team"]
        assert _setup_admin_client(client).get(f"/api/v1/admin/teams/{team['id']}").status_code == 200

        assert client.post("/api/v1/auth/logout").status_code == 200
        assert (
            client.post(
                "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
            ).status_code
            == 200
        )

        assert client.get("/api/v1/teams").json()["teams"] == []
        assert (
            client.patch(
                f"/api/v1/teams/{team['id']}", json={"name": "Stolen"}
            ).status_code
            == 403
        )
        assert client.delete(f"/api/v1/teams/{team['id']}").status_code == 403
        assert (
            client.get(f"/api/v1/workspace/brief?teamId={team['id']}").status_code
            == 403
        )


def test_user_reads_team_profile_and_activity(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        team_task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": lead["computerId"],
                "ownerUserId": ALICE,
                "title": "Team task",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        ).json()
        individual_task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": lead["computerId"],
                "ownerUserId": ALICE,
                "title": "Individual task",
                "assigneeUserId": ALICE,
                "assignedAgentId": lead["id"],
            },
        ).json()
        session = app.state.session_store.create_session(
            {
                "workspacePath": "/workspace/alice",
                "ownerUserId": ALICE,
                "ownerAgentId": lead["id"],
                "teamId": team["id"],
                "taskGoal": "Ship together",
            }
        )
        unrelated_session = app.state.session_store.create_session(
            {
                "workspacePath": "/workspace/alice",
                "ownerUserId": ALICE,
                "ownerAgentId": lead["id"],
                "taskGoal": "Work alone",
            }
        )
        node = app.state.registry.register({
            "sandboxId": "node_alice", "userId": ALICE, "workspacePath": "/workspace/alice",
            "token": "node_token", "protocolVersion": 1, "status": "ready",
        })
        store = app.state.daemon_store
        with store.engine.begin() as conn:
            conn.execute(insert(store.runs), [run_to_row({
                "runId": run_id, "nodeId": node["id"], "sessionId": thread["id"],
                "logicalAgentId": lead["id"], "taskGoal": thread["taskGoal"], "agent": "codex",
                "status": "running", "startedAt": "2026-07-23T00:00:00Z",
            }) for run_id, thread in (("run_team", session), ("run_individual", unrelated_session))])
        app.state.session_store.create_artifact(
            session["id"],
            {
                "kind": "workspace_file",
                "title": "delivery.md",
                "body": "# Delivered",
                "agentId": lead["id"],
            },
        )

        assert client.post("/api/v1/auth/logout").status_code == 200
        assert (
            client.post(
                "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
            ).status_code
            == 200
        )

        mark_task_ready(client, team_task)
        brief = client.get(f"/api/v1/workspace/brief?teamId={team['id']}")
        assert brief.status_code == 200
        payload = brief.json()
        assert payload["teamId"] == team["id"]
        assert [item["id"] for item in payload["sessions"]] == [session["id"]]
        assert [item["runId"] for item in payload["activeRuns"]] == ["run_team"]
        assert team_task["id"] in {item["id"] for item in payload["tasks"]}
        assert individual_task["id"] not in {item["id"] for item in payload["tasks"]}
        assert payload["metrics"]["artifactCount"] == 1
        assert client.get(f"/api/v1/teams/{team['id']}/artifacts").status_code == 404
        activity = client.get(f"/api/v1/workspace/brief?view=activity&teamId={team['id']}")
        assert activity.status_code == 200
        compact = activity.json()
        assert set(compact) == {"activeRuns", "sessions", "tasks"}
        assert [item["id"] for item in compact["sessions"]] == [session["id"]]
        assert [item["runId"] for item in compact["activeRuns"]] == ["run_team"]
        assert compact["tasks"] == payload["tasks"]


def test_team_rejects_cross_supervisor_members_and_assignment_conflicts(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "bob")
        alice = _agent(client, "alice", "Lead", "codex")
        bob = _agent(client, "bob", "Outsider", "claude")

        rejected = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Invalid",
                "leadAgentId": alice["id"],
                "memberAgentIds": [alice["id"], bob["id"]],
            },
        )
        assert rejected.status_code == 400
        assert rejected.json()["detail"] == "team_member_wrong_supervisor"

        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": alice["id"],
                "memberAgentIds": [alice["id"]],
            },
        ).json()["team"]
        conflict = client.post(
            "/api/v1/tasks",
            json={
                "title": "Conflicted",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedAgentId": alice["id"],
                "assignedTeamId": team["id"],
            },
        )
        assert conflict.status_code == 400
        assert conflict.json()["detail"] == "task_agent_and_team_conflict"


def test_team_task_owner_can_switch_to_one_of_their_agents(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "requester")
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Delegated delivery",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )

        assert client.post("/api/v1/auth/logout").status_code == 200
        assert (
            client.post(
                "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
            ).status_code
            == 200
        )

        switched = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"assignedAgentId": lead["id"], "assignedTeamId": None},
        )

        assert switched.status_code == 200
        updated = switched.json()
        assert updated["assignedAgentId"] == lead["id"]
        assert "assignedTeamId" not in updated
        assert updated["assigneeUserId"] == ALICE

        reassigned_team = client.put(
            f"/api/v1/tasks/{task['id']}/assignment", json={"teamId": team["id"]}
        )
        assert reassigned_team.status_code == 200
        assert reassigned_team.json()["assignedTeamId"] == team["id"]

        reassigned_agent = client.put(
            f"/api/v1/tasks/{task['id']}/assignment", json={"agentId": lead["id"]}
        )
        assert reassigned_agent.status_code == 200
        assert reassigned_agent.json()["assignedAgentId"] == lead["id"]
        assert "assignedTeamId" not in reassigned_agent.json()


def test_owner_can_patch_owner_only_task_to_owners_team(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        legacy = app.state.task_store.create_task(
            {
                "title": "Owner-only task",
                "ownerUserId": ALICE,
                "computerId": lead["computerId"],
            }
        )

        _login(client, "alice")
        assigned = client.patch(
            f"/api/v1/tasks/{legacy['id']}", json={"assignedTeamId": team["id"]}
        )

        assert assigned.status_code == 200
        assert assigned.json()["assignedTeamId"] == team["id"]


def test_team_task_cannot_bypass_lead_routing_through_pickup(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        _login(client, "alice")
        task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": lead["computerId"],
                "ownerUserId": ALICE,
                "title": "Keep Team routing",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        ).json()

        pickup = client.post(
            f"/api/v1/tasks/{task['id']}/pickups", json={"agentId": lead["id"]}
        )

        assert pickup.status_code == 409
        assert pickup.json()["detail"] == "team_task_requires_team_start"
        unchanged = client.get(f"/api/v1/tasks/{task['id']}").json()
        assert unchanged["assignedTeamId"] == team["id"]
        assert "assignedAgentId" not in unchanged


def test_agent_pickup_thread_is_owned_by_the_task_owner(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "requester")
        app.state.registry.register(
            {
                "sandboxId": "test_node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces"],
                "status": "ready",
            }
        )
        agent = _agent(client, "alice", "Builder", "codex")
        task = _routine_run(
            app,
            {
                "title": "Delegated pickup",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            }
        )

        _login(client, "alice")
        pickup = client.post(
            f"/api/v1/tasks/{task['id']}/pickups", json={"agentId": agent["id"]}
        )

        assert pickup.status_code == 202
        payload = pickup.json()
        assert payload["task"]["assigneeUserId"] == ALICE
        assert payload["session"]["ownerUserId"] == ALICE
        assert payload["session"]["ownerAgentId"] == agent["id"]
        duplicate = client.post(
            f"/api/v1/tasks/{task['id']}/pickups", json={"agentId": agent["id"]}
        )
        assert duplicate.status_code == 409
        assert duplicate.json()["detail"] == "task_execution_active"


def test_task_owner_can_edit_delegated_team_task_without_reassigning_it(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "requester")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Delegated work",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        assert client.post("/api/v1/auth/logout").status_code == 200
        assert (
            client.post(
                "/api/v1/auth/login",
                json={"username": "alice", "password": "userpass"},
            ).status_code
            == 200
        )

        edited = client.patch(
            f"/api/v1/tasks/{task['id']}",
            json={
                "title": "Delegated work clarified",
                "assignedAgentId": None,
                "assignedTeamId": team["id"],
            },
        )

        assert edited.status_code == 200
        assert edited.json()["title"] == "Delegated work clarified"
        assert edited.json()["assignedTeamId"] == team["id"]


def test_deleting_lead_agent_promotes_next_member(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]

        assert _setup_admin_client(client).delete(f"/api/v1/admin/agents/{lead['id']}").status_code == 200

        updated = app.state.team_store.get_team(team["id"])
        assert updated["leadAgentId"] == support["id"]
        assert updated["memberAgentIds"] == [support["id"]]


def test_team_emptied_by_agent_deletion_is_disabled_and_restaffable(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        only = _agent(client, "alice", "Only", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": only["id"],
                "memberAgentIds": [only["id"]],
            },
        ).json()["team"]

        assert _setup_admin_client(client).delete(f"/api/v1/admin/agents/{only['id']}").status_code == 200
        emptied = app.state.team_store.get_team(team["id"])
        assert emptied["memberAgentIds"] == []
        assert emptied["enabled"] is False

        renamed = _setup_admin_client(client).patch(
            f"/api/v1/admin/teams/{team['id']}", json={"name": "Delivery (paused)"}
        )
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["team"]["name"] == "Delivery (paused)"

        reenabled = _setup_admin_client(client).patch(
            f"/api/v1/admin/teams/{team['id']}", json={"enabled": True}
        )
        assert reenabled.status_code == 400
        assert reenabled.json()["detail"] == "team_members_required"

        fresh = _agent(client, "alice", "Fresh", "claude")
        restaffed = _setup_admin_client(client).patch(
            f"/api/v1/admin/teams/{team['id']}",
            json={
                "leadAgentId": fresh["id"],
                "memberAgentIds": [fresh["id"]],
                "enabled": True,
            },
        )
        assert restaffed.status_code == 200, restaffed.text
        assert restaffed.json()["team"]["enabled"] is True
        assert restaffed.json()["team"]["lead"]["id"] == fresh["id"]


def test_startup_preserves_invalid_standalone_rosters_and_repairs_project_rosters(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        deleted_lead = _agent(client, "alice", "Deleted lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Legacy delivery",
                "leadAgentId": deleted_lead["id"],
                "memberAgentIds": [deleted_lead["id"], support["id"]],
            },
        ).json()["team"]
        team = app.state.team_store.get_team(team["id"])
        project = project_for_team(app, ALICE, team)
        project_team = app.state.team_store.create_team(ALICE, {
            "name": "Legacy project delivery",
            "leadAgentId": deleted_lead["id"],
            "memberAgentIds": [deleted_lead["id"], support["id"]],
            "projectId": project["id"],
            "workflowSteps": [{
                "id": "build", "name": "Build", "agentId": deleted_lead["id"],
                "instructions": "Build", "acceptanceCriteria": ["Passes"],
            }],
        })

        # Simulate historical data written by a runtime that deleted the agent
        # without removing its Team membership.
        app.state.agent_store.delete_agent(deleted_lead["id"])

        for _ in range(2):
            restarted = create_app(root)
            # A refused standalone migration must not silently replace its Lead
            # and then migrate a different process on the next restart.
            assert restarted.state.team_store.get_team(team["id"]) == team
            assert restarted.state.context.workflow_store.list_workflows(ALICE, standalone_only=True) == []
            repaired = restarted.state.team_store.get_team(project_team["id"])
            assert repaired["leadAgentId"] == support["id"]
            assert repaired["memberAgentIds"] == [support["id"]]


def test_task_assigned_to_team_starts_all_members_lead_first_in_assignee_thread(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "requester")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )

        assert task["assignedTeamId"] == team["id"]
        assert "assignedAgentId" not in task
        _login(client, "alice")
        started = client.post(
            f"/api/v1/tasks/{task['id']}/runs",
            json={"assignments": [{"agent": "pi"}]},
        )

        assert started.status_code == 202
        payload = started.json()
        assert payload["dispatch"]["state"] == "started"
        assert payload["session"]["teamId"] == team["id"]
        assert payload["session"]["ownerUserId"] == ALICE
        assert payload["session"]["ownerAgentId"] == lead["id"]
        assert (
            client.get(f"/api/v1/threads/{payload['session']['id']}").json()["teamId"]
            == team["id"]
        )
        assert payload["session"]["agentRuns"] == []
        [lead_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert lead_command["logicalAgentId"] == lead["id"]
        _mark_executing(app, "node_alice", lead_command)
        [lead_run] = app.state.session_store.get_session(
            payload["session"]["id"]
        )["agentRuns"]
        assert lead_run["logicalAgentId"] == lead["id"]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": lead_command["id"],
                "sessionId": lead_command["sessionId"],
                "runId": lead_command["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(lead_command),
                "agentLog": "lead result",
            },
            "node_token",
        )
        [support_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert support_command["logicalAgentId"] == support["id"]
        assert support_command["agent"] == "claude"


def test_team_task_start_has_no_execution_mode(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Reviewers",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": computer_id(app.state.registry.get("node_alice")),
                "ownerUserId": ALICE,
                "title": "Review with the team",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        ).json()

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202
        [lead_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert "mode" not in lead_command
        assert lead_command["logicalAgentId"] == lead["id"]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": lead_command["id"],
                "sessionId": lead_command["sessionId"],
                "runId": lead_command["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(lead_command),
                "agentLog": "support review",
            },
            "node_token",
        )
        [support_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert "mode" not in support_command
        assert support_command["logicalAgentId"] == support["id"]


def test_unroutable_team_start_requests_capacity_and_queues_scheduler_retry(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        # This test exercises the legacy phantom-placement attach path
        # (_attach_never_run_agent_to_managed_capacity in
        # relay/agents/routing.py): an agent with a placement that
        # has no computerId and points at a node that was never actually
        # registered, representing pre-Task-3 data or anything created by
        # writing directly to the store. computerId is optional at the
        # store layer (Task 1) — only the POST /admin/agents API layer
        # (create_agent_for_user) requires one — so this fixture goes
        # straight to the store to construct that state, bypassing the API.
        lead = app.state.agent_store.create_agent(
            ALICE,
            {
                "displayName": "Lead",
                "executorKind": "codex",
                "defaultRole": "implementer",
            },
        )
        app.state.agent_placement_store.create_placement(lead, "test_node_alice")
        # The team API pins a team to a computer; this phantom placement has
        # none, so the legacy team goes straight to the store as well.
        team = app.state.team_store.create_team(
            ALICE,
            {
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        )
        task = _routine_run(
            client.app,
            {
                "ownerUserId": ALICE,
                "title": "Wait for the lead",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        assert task["status"] == "backlog"

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202
        payload = started.json()
        assert payload["session"] is None
        assert payload["dispatch"]["state"] == "queued"
        assert payload["task"]["status"] == "assigned"
        assert payload["task"]["activity"][-1]["message"] == (
            "Managed node provisioning requested."
        )
        [managed] = app.state.managed_node_store.list_nodes()
        assert managed["userId"] == ALICE
        assert client.get(f"/api/v1/tasks/{task['id']}").json()["status"] == "assigned"

        attempt = _setup_admin_client(client).post(f"/api/v1/admin/managed-nodes/{managed['id']}/attempts")
        assert attempt.status_code == 201
        enrolled = client.post(
            "/api/v1/daemon-node-enrollments",
            json={"workspacePath": "/workspace/alice"},
            headers={
                "Authorization": f"Enrollment {attempt.json()['enrollmentCredential']}"
            },
        )
        assert enrolled.status_code == 201
        runtime = enrolled.json()
        registered = client.post(
            "/api/v1/daemon-node-registrations",
            json={
                "sandboxId": runtime["sandboxId"],
                "token": runtime["token"],
                "workspacePath": "/workspace/alice",
                "sandboxMode": "boxlite",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            },
        )
        assert registered.status_code == 200

        tick = asyncio.run(app.state.task_scheduler.tick())

        assert tick.dispatched == 1
        commands = client.get(
            f"/api/v1/daemon-nodes/{runtime['sandboxId']}/commands",
            headers={"Authorization": f"Bearer {runtime['token']}"},
        ).json()["commands"]
        [command] = commands
        assert command["logicalAgentId"] == lead["id"]
        placements = app.state.agent_placement_store.list_placements(
            agent_id=lead["id"]
        )
        assert any(
            placement.get("computerId") == f"managed:{managed['id']}"
            for placement in placements
        )


def test_team_reviewer_reviews_the_leads_work_and_carries_its_role(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex", place=False, role="implementer")
        reviewer = _agent(
            client, "alice", "Reviewer", "claude", place=False, role="reviewer"
        )
        for agent in (lead, reviewer):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], reviewer["id"]],
            },
        ).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": computer_id(app.state.registry.get("node_alice")),
                "ownerUserId": ALICE,
                "title": "Build it and check it",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        ).json()

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202
        [lead_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert lead_command["phase"] == "execution"
        assert lead_command["role"] == "implementer"
        assert lead_command["state"]["agent_role"] == "implementer"
        _mark_executing(app, "node_alice", lead_command)
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": lead_command["id"],
                "sessionId": lead_command["sessionId"],
                "runId": lead_command["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(lead_command),
                "agentLog": "built it",
            },
            "node_token",
        )

        [review_command] = app.state.registry.take_commands("node_alice", "node_token")
        # The role shapes the contribution without switching execution modes.
        assert review_command["phase"] == "review"
        assert review_command["role"] == "reviewer"
        assert review_command["state"]["agent_role"] == "reviewer"
        _mark_executing(app, "node_alice", review_command)
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": review_command["id"],
                "sessionId": review_command["sessionId"],
                "runId": review_command["runId"],
                "agent": "claude",
                "exitCode": 0,
                **_successful_work_report(review_command),
                "agentLog": "looks fine",
            },
            "node_token",
        )

        _finish_synthesis(app)

        # The reviewer role contributes to the same adaptive round; the role
        # does not force a separate task mode or terminal status.
        assert client.get(f"/api/v1/tasks/{task['id']}").json()["status"] == "review"
        session = client.get(f"/api/v1/threads/{lead_command['sessionId']}").json()
        assert [run["role"] for run in session["agentRuns"]] == [
            "implementer",
            "reviewer",
            "implementer",
        ]


def test_team_start_runs_on_the_placement_node_not_any_ready_node(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        # The team is placed here; the decoy below registers later and is
        # therefore the node a plain ready-node scan would hand back first.
        for node_id in ("node_alice_team", "node_alice_idle"):
            app.state.registry.register(
                {
                    "sandboxId": node_id,
                    "userId": ALICE,
                    "token": f"{node_id}_token",
                    "workspacePath": f"/workspace/{node_id}",
                    "protocolVersion": 1,
                    "supportedAgents": ["codex", "claude"],
                    "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                    "status": "ready",
                }
            )
        lead = _agent(client, "alice", "Lead", "codex", place=False)
        support = _agent(client, "alice", "Support", "claude", place=False)
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice_team"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": computer_id(app.state.registry.get("node_alice_team")),
                "ownerUserId": ALICE,
                "title": "Ship from the placement node",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        ).json()

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert started.status_code == 202
        session = started.json()["session"]
        assert session["daemonNodeId"] == "node_alice_team"
        assert session["workspacePath"] == "/workspace/node_alice_team"
        assert (
            app.state.registry.take_commands("node_alice_idle", "node_alice_idle_token")
            == []
        )
        [command] = app.state.registry.take_commands(
            "node_alice_team", "node_alice_team_token"
        )
        assert command["logicalAgentId"] == lead["id"]


@pytest.mark.parametrize("executing", [False, True])
def test_start_on_an_active_team_task_leaves_its_status_alone(monkeypatch, executing) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex", place=False)
        assert (
            _setup_admin_client(client).post(
                f"/api/v1/admin/agents/{lead['id']}/placements",
                json={"daemonNodeId": "node_alice"},
            ).status_code
            == 201
        )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = client.post(
            "/api/v1/tasks",
            json={
                "computerId": computer_id(app.state.registry.get("node_alice")),
                "ownerUserId": ALICE,
                "title": "Already under way",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        ).json()
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert started.json()["dispatch"]["state"] == "started"
        assert client.get(f"/api/v1/tasks/{task['id']}").json()["status"] == "assigned"
        [command] = app.state.registry.take_commands("node_alice", "node_token")
        if executing:
            _mark_executing(app, "node_alice", command)
        expected_status = "running" if executing else "assigned"
        assert client.get(f"/api/v1/tasks/{task['id']}").json()["status"] == expected_status

        # Disabling the team makes resolution fail permanently; a second start
        # must not blocked-out a task whose run is still in flight.
        assert (
            _setup_admin_client(client).patch(
                f"/api/v1/admin/teams/{team['id']}", json={"enabled": False}
            ).status_code
            == 200
        )
        again = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})

        assert again.status_code == 202
        assert again.json()["dispatch"]["state"] == "queued"
        assert again.json()["dispatch"]["code"] == "task_execution_active"
        assert client.get(f"/api/v1/tasks/{task['id']}").json()["status"] == expected_status
        assert app.state.registry.take_commands("node_alice", "node_token") == []


def test_project_task_refuses_a_team_assignment_without_opening_a_room(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "requester")
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        project = project_for_team(client.app, ALICE, team)

        refused = client.post(
            "/api/v1/tasks",
            json={
                "projectId": project["id"],
                "title": "Create the Team thread",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
                "createSession": True,
            },
        )

        # Project work names a roster Agent or the Project's own Workflow. The
        # refused assignment never opens a room or links a Thread.
        assert refused.status_code == 400
        assert refused.json()["detail"] == "project_team_assignment_forbidden"
        assert client.app.state.session_store.list_session_snapshots(
            owner_user_id=ALICE
        ) == []


def test_linked_session_uses_team_task_assignee_lead_and_team_ownership(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        _user(client, "requester")
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Link a Team thread",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )

        _login(client, "alice")
        created = client.post(
            "/api/v1/threads",
            json={"taskGoal": "Link a Team thread", "taskId": task["id"]},
        )

        assert created.status_code == 201
        session = created.json()
        assert session["teamId"] == team["id"]
        assert session["ownerUserId"] == ALICE
        assert session["ownerAgentId"] == lead["id"]
        assert session["participants"] == ["human", "codex", "claude"]


def test_manual_team_routine_start_creates_retryable_team_occurrence(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        _login(client, "alice")
        routine = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=lead),
                "title": "Run the Team routine",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
                "isRoutine": True,
                "routineState": "active",
                "routineTriggers": WEEKLY_TRIGGERS,
            },
        ).json()

        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{routine['id']}/runs", json={})

        assert started.status_code == 202
        payload = started.json()
        assert payload["session"] is None
        occurrence = payload["task"]
        assert occurrence["id"] != routine["id"]
        assert occurrence["sourceRoutineId"] == routine["id"]
        assert occurrence["assignedTeamId"] == team["id"]
        assert occurrence["status"] == "assigned"
        refreshed = client.get(f"/api/v1/tasks/{routine['id']}").json()
        assert occurrence["id"] in refreshed["occurrenceIds"]
        [managed] = app.state.managed_node_store.list_nodes()
        assert managed["userId"] == ALICE


def test_manual_team_routine_start_reuses_occurrence_promoted_today(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")

    class FixedDate(date):
        @classmethod
        def today(cls) -> date:
            return cls(2026, 7, 23)

    monkeypatch.setattr(task_payloads, "date", FixedDate)
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        assert (
            _setup_admin_client(client).post(
                f"/api/v1/admin/agents/{lead['id']}/placements",
                json={"daemonNodeId": "node_alice"},
            ).status_code
            == 201
        )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        _login(client, "alice")
        routine = client.post(
            "/api/v1/tasks",
            json={"computerId": computer_for_automation(client, agent=lead),
                "title": "Run today's Team routine",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
                "isRoutine": True,
                "routineState": "active",
                "routineTriggers": WEEKLY_TRIGGERS,
            },
        ).json()
        promoted = fire_now(app.state.task_store, routine["id"], run_date="2026-07-23")
        assert promoted is not None
        _login(client, "alice")
        first_start = client.post(f"/api/v1/tasks/{promoted['id']}/runs", json={})
        assert first_start.status_code == 202
        assert first_start.json()["session"] is not None

        started = client.post(f"/api/v1/tasks/{routine['id']}/runs", json={})

        assert started.status_code == 202
        assert started.json()["task"]["id"] == promoted["id"]
        assert started.json()["session"]["id"] == first_start.json()["session"]["id"]
        assert started.json()["dispatch"] == {
            "state": "started",
            "code": "already_started",
        }
        refreshed = client.get(f"/api/v1/tasks/{routine['id']}").json()
        assert refreshed["occurrenceIds"] == [promoted["id"]]
        assert refreshed["linkedSessionIds"] == [first_start.json()["session"]["id"]]


def test_empty_team_cannot_create_a_task_thread_without_lead_ownership(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        # Deleting the team's only agent empties and disables the team.
        assert _setup_admin_client(client).delete(f"/api/v1/admin/agents/{lead['id']}").status_code == 200

        create_with_thread = client.post(
            "/api/v1/tasks",
            json={
                "ownerUserId": ALICE,
                "title": "No lead thread",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
                "createSession": True,
            },
        )

        assert create_with_thread.status_code == 409
        assert create_with_thread.json()["detail"] == "team_invalid"

        # Emptying the team disabled it, so even a thread-less assignment is
        # refused up front instead of failing later when a thread is linked.
        task = client.post(
            "/api/v1/tasks",
            json={
                "ownerUserId": ALICE,
                "title": "No lead task",
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        assert task.status_code == 409
        assert task.json()["detail"] == "team_invalid"


def test_assign_endpoint_rejects_unavailable_team(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = client.post(
            "/api/v1/tasks",
            json={
                "title": "Assignable",
                "computerId": lead["computerId"],
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
            },
        ).json()

        _login(client, "alice")
        assigned = client.put(
            f"/api/v1/tasks/{task['id']}/assignment", json={"teamId": team["id"]}
        )
        assert assigned.status_code == 200
        assert assigned.json()["assignedTeamId"] == team["id"]
        assert assigned.json()["status"] == "assigned"

        assert (
            _setup_admin_client(client).patch(
                f"/api/v1/admin/teams/{team['id']}", json={"enabled": False}
            ).status_code
            == 200
        )
        rejected = client.put(
            f"/api/v1/tasks/{task['id']}/assignment", json={"teamId": team["id"]}
        )
        assert rejected.status_code == 409
        assert rejected.json()["detail"] == "team_disabled"


def test_message_to_a_team_thread_runs_every_member_lead_first(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex", role="reviewer")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        task_round = next(
            event
            for event in app.state.session_store.get_session(session_id)["events"]
            if event["type"] == "collaboration.round.started"
        )
        assert task_round["manifest"]["source"] == "task"
        assert task_round["manifest"]["workScope"] == {"kind": "task", "taskId": task["id"]}
        assert task_round["manifest"]["strategy"] == "coordinate"
        assert all(
            assignment["assignmentId"]
            for assignment in task_round["manifest"]["assignments"]
        )
        first = app.state.registry.take_commands("node_alice", "node_token")[0]
        assert "mode" not in first
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": first["id"],
                "sessionId": session_id,
                "runId": first["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(first),
                "agentLog": "lead result",
            },
            "node_token",
        )
        second = app.state.registry.take_commands("node_alice", "node_token")[0]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": second["id"],
                "sessionId": session_id,
                "runId": second["runId"],
                "agent": "claude",
                "exitCode": 0,
                **_successful_work_report(second),
                "agentLog": "support result",
            },
            "node_token",
        )

        _finish_synthesis(app)
        answered = client.post(
            f"/api/v1/threads/{session_id}/messages",
            json={
                "text": "one more pass please",
                "intent": "accomplish",
                "idempotencyKey": "message_room_1",
            },
        )

        assert answered.status_code == 202
        [room_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert room_command["logicalAgentId"] == lead["id"]
        request = (
            app.state.registry.daemon_store.active_run_request_for_session_any_node(
                session_id
            )
        )
        assert [item["agentId"] for item in request["assignments"]] == [
            lead["id"],
            support["id"],
            lead["id"],
        ]
        assert request["assignments"][0]["coordinator"] is True
        assert request["assignments"][0]["mode"] == "action"
        assert "adaptive" not in request["assignments"][0]
        assert request["assignments"][0]["phase"] == "execution"
        assert request["assignments"][0]["brief"]
        assert request["assignments"][0]["teamSnapshot"] == {
            "workContractVersion": 1,            "teamId": team["id"],
            "teamRevision": team["updatedAt"],
            "memberAgentIds": [lead["id"], support["id"]],
            "leadAgentId": lead["id"],
            "collaborationStyle": "lead_led",
            "workflowId": "preset:lead_led",
            "workflowKind": "predefined",
        }
        round_events = [
            event
            for event in app.state.session_store.get_session(session_id)["events"]
            if event["type"] == "collaboration.round.started"
            and event["manifest"]["source"] == "message"
        ]
        assert len(round_events) == 1
        manifest = round_events[0]["manifest"]
        assert room_command["delivery"] == {
            "type": "assignment-attempt",
            "attemptId": room_command["runId"],
            "collaborationId": manifest["collaborationId"],
            "roundId": manifest["roundId"],
            "assignmentId": manifest["assignments"][0]["assignmentId"],
            "workItemId": manifest["assignments"][0]["assignmentId"],
        }
        assert manifest["strategy"] == "coordinate"
        assert manifest["source"] == "message"
        assert manifest["teamSnapshot"] == request["assignments"][0]["teamSnapshot"]
        assert [item["assignmentId"] for item in manifest["assignments"]] == [
            item["assignmentId"] for item in request["assignments"]
        ]
        assert all(item["assignmentId"] for item in request["assignments"])
        assert (
            room_command["state"]["assignment_brief"]
            == (request["assignments"][0]["brief"])
        )
        assert room_command["state"]["team_phase"] == "execution"
        work_graph = manifest["workGraph"]
        assert [item["ownerAgentId"] for item in work_graph["items"]] == [
            lead["id"],
            support["id"],
            lead["id"],
        ]
        assert work_graph["items"][1]["delegationAuthority"] == "conductor"
        assert work_graph["items"][1]["dependsOnWorkItemIds"] == [
            work_graph["items"][0]["workItemId"]
        ]
        assert (
            room_command["state"]["work_item_id"]
            == work_graph["items"][0]["workItemId"]
        )
        assert room_command["state"]["depends_on_work_item_ids"] == []
        first_run = app.state.session_store.get_session(session_id)["agentRuns"][-1]
        assert first_run["dependsOnWorkItemIds"] == []
        assert first_run["teamPhase"] == "execution"
        assert "adaptive_execution" not in room_command["state"]


def test_message_to_a_team_thread_reports_a_disabled_team(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        assert (
            _setup_admin_client(client).post(
                f"/api/v1/admin/agents/{lead['id']}/placements",
                json={"daemonNodeId": "node_alice"},
            ).status_code
            == 201
        )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        command = app.state.registry.take_commands("node_alice", "node_token")[0]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": session_id,
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(command),
                "agentLog": "done",
            },
            "node_token",
        )
        _setup_admin_client(client).patch(f"/api/v1/admin/teams/{team['id']}", json={"enabled": False})

        answered = client.post(
            "/api/v1/agent-runs",
            json={"taskGoal": "another pass", "sessionId": session_id},
        )

        assert answered.status_code == 409
        assert answered.json()["detail"]["code"] == "team_disabled"


def test_explicit_assignment_to_a_disabled_team_requires_a_recovery_decision(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        assert (
            _setup_admin_client(client).post(
                f"/api/v1/admin/agents/{lead['id']}/placements",
                json={"daemonNodeId": "node_alice"},
            ).status_code
            == 201
        )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        command = app.state.registry.take_commands("node_alice", "node_token")[0]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": session_id,
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(command),
                "agentLog": "done",
            },
            "node_token",
        )
        _setup_admin_client(client).patch(f"/api/v1/admin/teams/{team['id']}", json={"enabled": False})

        answered = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "another pass",
                "sessionId": session_id,
                "assignments": [{"agentId": lead["id"]}],
            },
        )

        assert answered.status_code == 409
        assert answered.json()["detail"]["code"] == "team_disabled"

        recovered = client.post(
            f"/api/v1/threads/{session_id}/recoveries",
            json={
                "kind": "rerun",
                "targetAgentId": lead["id"],
                "mode": "action",
                "note": "try the same participant again",
            },
        )

        assert recovered.status_code == 202
        request = (
            app.state.registry.daemon_store.active_run_request_for_session_any_node(
                session_id
            )
        )
        assert [item["agentId"] for item in request["assignments"]] == [lead["id"]]
        recovery_round = [
            event
            for event in recovered.json()["events"]
            if event["type"] == "collaboration.round.started"
        ][-1]
        assert recovery_round["manifest"]["source"] == "recovery"
        assert recovery_round["manifest"]["address"] == {
            "kind": "members",
            "agentIds": [lead["id"]],
        }


def test_agent_runs_still_requires_an_assignment_for_a_solo_thread(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")

        refused = client.post("/api/v1/agent-runs", json={"taskGoal": "do something"})

        assert refused.status_code == 400


def test_agent_runs_creates_a_team_thread_from_a_team_id(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        _login(client, "alice")

        started = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "ship the release",
                "teamId": team["id"],
                "daemonNodeId": "node_alice",
            },
        )

        assert started.status_code == 202
        session = started.json()
        assert session["teamId"] == team["id"]
        assert session["ownerUserId"] == ALICE
        request = (
            app.state.registry.daemon_store.active_run_request_for_session_any_node(
                session["id"]
            )
        )
        assert [item["agentId"] for item in request["assignments"]] == [
            lead["id"],
            support["id"],
            lead["id"],
        ]
        assert request["assignments"][0]["coordinator"] is True
        assert request["assignments"][0]["teamSnapshot"]["teamId"] == team["id"]
        [command] = app.state.registry.take_commands("node_alice", "node_token")
        assert command["logicalAgentId"] == lead["id"]


def test_agent_runs_rejects_a_team_id_that_does_not_match_the_thread(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        assert (
            _setup_admin_client(client).post(
                f"/api/v1/admin/agents/{lead['id']}/placements",
                json={"daemonNodeId": "node_alice"},
            ).status_code
            == 201
        )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        _login(client, "alice")
        solo = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "solo thread",
                "assignments": [{"agentId": lead["id"]}],
            },
        )
        assert solo.status_code == 202

        mismatched = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "keep going",
                "sessionId": solo.json()["id"],
                "teamId": team["id"],
            },
        )

        assert mismatched.status_code == 400


def test_a_team_thread_refuses_an_assignment_outside_the_room(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        outsider = _agent(client, "alice", "Outsider", "claude")
        for agent in (lead, outsider):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"]],
            },
        ).json()["team"]
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        command = app.state.registry.take_commands("node_alice", "node_token")[0]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": session_id,
                "runId": command["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(command),
                "agentLog": "done",
            },
            "node_token",
        )

        refused = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "you handle it",
                "sessionId": session_id,
                "assignments": [{"agentId": outsider["id"]}],
            },
        )

        assert refused.status_code == 409
        assert refused.json()["detail"]["code"] == "agent_forbidden"


def test_a_team_thread_accepts_an_assignment_naming_one_member(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
                "memberConfigs": {support["id"]: {"role": "tester", "roleLevel": "junior"}},
            },
        ).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        for executor in ("codex", "claude", "codex"):
            command = app.state.registry.take_commands("node_alice", "node_token")[0]
            app.state.registry.handle_event(
                "node_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": session_id,
                    "runId": command["runId"],
                    "agent": executor,
                    "exitCode": 0,
                    **_successful_work_report(command),
                    "agentLog": "done",
                },
                "node_token",
            )

        answered = client.post(
            f"/api/v1/threads/{session_id}/messages",
            json={
                "text": "just you, Support",
                "intent": "accomplish",
                "addressAgentId": support["id"],
                "idempotencyKey": "message_support_1",
            },
        )

        assert answered.status_code == 202
        request = (
            app.state.registry.daemon_store.active_run_request_for_session_any_node(
                session_id
            )
        )
        assert [item["agentId"] for item in request["assignments"]] == [support["id"]]
        round_event = next(
            event
            for event in reversed(
                app.state.session_store.get_session(session_id)["events"]
            )
            if event["type"] == "collaboration.round.started"
        )
        assert round_event["manifest"]["strategy"] == "direct"
        [assignment] = round_event["manifest"]["assignments"]
        assert (assignment["role"], assignment["roleLevel"]) == ("tester", "junior")
        [command] = app.state.registry.take_commands("node_alice", "node_token")
        assert command["logicalAgentId"] == support["id"]
        [run] = [
            run for run in app.state.session_store.get_session(session_id)["agentRuns"]
            if run["id"] == command["runId"]
        ]
        assert (run["role"], run["roleLevel"]) == ("tester", "junior")
        assert round_event["manifest"]["address"] == {
            "kind": "members",
            "agentIds": [support["id"]],
        }


def test_message_to_a_team_thread_runs_every_member_as_the_owning_user(
    monkeypatch,
) -> None:
    """Same expansion as the lead-first test above, but exercised as the
    non-admin user who owns the team rather than as the bootstrap admin.

    `team_user_id` in agent_routes.run_logical_agents takes the admin
    branch (`session.get("ownerUserId")`) when the actor is an admin, and
    the user branch (`actor["userId"]`) otherwise. Every other test in
    this module posts as admin, so only the admin branch had coverage; this
    proves the actual product path -- a non-admin actor continuing their own
    team thread -- still expands to every member.
    """
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        first = app.state.registry.take_commands("node_alice", "node_token")[0]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": first["id"],
                "sessionId": session_id,
                "runId": first["runId"],
                "agent": "codex",
                "exitCode": 0,
                **_successful_work_report(first),
                "agentLog": "lead result",
            },
            "node_token",
        )
        second = app.state.registry.take_commands("node_alice", "node_token")[0]
        app.state.registry.handle_event(
            "node_alice",
            {
                "type": "run.completed",
                "commandId": second["id"],
                "sessionId": session_id,
                "runId": second["runId"],
                "agent": "claude",
                "exitCode": 0,
                **_successful_work_report(second),
                "agentLog": "support result",
            },
            "node_token",
        )

        _finish_synthesis(app)
        _login(client, "alice")
        answered = client.post(
            "/api/v1/agent-runs",
            json={"taskGoal": "one more pass please", "sessionId": session_id},
        )

        assert answered.status_code == 202
        [room_command] = app.state.registry.take_commands("node_alice", "node_token")
        assert room_command["logicalAgentId"] == lead["id"]
        request = (
            app.state.registry.daemon_store.active_run_request_for_session_any_node(
                session_id
            )
        )
        assert [item["agentId"] for item in request["assignments"]] == [
            lead["id"],
            support["id"],
            lead["id"],
        ]


def test_a_team_thread_narrows_to_one_member_for_the_owning_user(
    monkeypatch,
) -> None:
    """Same narrowing as the naming test above, but exercised as the
    non-admin user who owns the team, so the user branch of
    `team_user_id` is exercised alongside an explicit assignment.
    """
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        app.state.registry.register(
            {
                "sandboxId": "node_alice",
                "userId": ALICE,
                "token": "node_token",
                "workspacePath": "/workspace/alice",
                "protocolVersion": 1,
                "supportedAgents": ["codex", "claude"],
                "capabilities": [PROJECT_CAPABILITY, "task-workspaces", "workspace-scope", "thread-workspaces", "work-results", "round-result"],
                "status": "ready",
            }
        )
        lead = _agent(client, "alice", "Lead", "codex")
        support = _agent(client, "alice", "Support", "claude")
        for agent in (lead, support):
            assert (
                _setup_admin_client(client).post(
                    f"/api/v1/admin/agents/{agent['id']}/placements",
                    json={"daemonNodeId": "node_alice"},
                ).status_code
                == 201
            )
        team = _setup_admin_client(client).post(
            "/api/v1/admin/teams",
            json={
                "ownerUserId": ALICE,
                "name": "Delivery",
                "leadAgentId": lead["id"],
                "memberAgentIds": [lead["id"], support["id"]],
            },
        ).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        task = _routine_run(
            client.app,
            {
                "title": "Ship with the team",
                "ownerUserId": ALICE,
                "assigneeUserId": ALICE,
                "assignedTeamId": team["id"],
            },
        )
        _login(client, "alice")
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        session_id = started.json()["session"]["id"]
        for executor in ("codex", "claude", "codex"):
            command = app.state.registry.take_commands("node_alice", "node_token")[0]
            app.state.registry.handle_event(
                "node_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": session_id,
                    "runId": command["runId"],
                    "agent": executor,
                    "exitCode": 0,
                    **_successful_work_report(command),
                    "agentLog": "done",
                },
                "node_token",
            )

        _login(client, "alice")
        answered = client.post(
            "/api/v1/agent-runs",
            json={
                "taskGoal": "just you, Support",
                "sessionId": session_id,
                "assignments": [{"agentId": support["id"]}],
            },
        )

        assert answered.status_code == 202
        request = (
            app.state.registry.daemon_store.active_run_request_for_session_any_node(
                session_id
            )
        )
        assert [item["agentId"] for item in request["assignments"]] == [support["id"]]


@pytest.fixture
def recovery_team_thread(monkeypatch, tmp_path):
    from relay.sessions.controller import SessionController

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap(client)
    _user(client, "alice")
    lead = _agent(client, "alice", "Lead", "codex", role="planner")
    reviewer = _agent(client, "alice", "Reviewer", "codex", role="reviewer")
    app.state.registry.update_status("test_node_alice", {"status": "ready"})
    response = _setup_admin_client(client).post(
        "/api/v1/admin/teams",
        json={
            "ownerUserId": ALICE,
            "name": "Delivery",
            "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], reviewer["id"]],
        },
    )
    assert response.status_code == 201, response.text
    team = response.json()["team"]
    controller = SessionController(
        app.state.session_store,
        owner_user_id=ALICE,
        owner_agent_id=lead["id"],
        team_id=team["id"],
        daemon_node_id="test_node_alice",
        workspace_layout="thread",
    )
    session = controller.create_session("Build a login page")
    _login(client, "alice")
    return client, controller, session, team, reviewer


@pytest.mark.parametrize("resume", [True, False])
def test_resuming_a_rerun_reopens_the_agents_runtime_conversation(recovery_team_thread, resume) -> None:
    """Retry starts over; Resume hands the agent's own CLI conversation back."""
    from relay.sessions.agent_state import initial_agent_state

    client, controller, session, _team, reviewer = recovery_team_thread
    controller.record_agent_started(session["id"], {
        "runId": "run_before", "agent": "codex", "logicalAgentId": reviewer["id"],
    })
    controller.record_agent_completed(session["id"], initial_agent_state(session["taskGoal"]), {
        "runId": "run_before", "agent": "codex", "status": "cancelled", "exitCode": 130,
        "agentLog": "", "runtimeSessionId": "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
    })
    controller.fail_session(session["id"], "Backend outage stopped the run")

    response = client.post(f"/api/v1/threads/{session['id']}/recoveries", json={
        "kind": "rerun", "targetAgentId": reviewer["id"], "resume": resume, "idempotencyKey": f"resume-{resume}",
    })

    assert response.status_code == 202, response.text
    assert response.json()["execution"]["phase"] == "queued"
    command = client.app.state.registry.take_commands("test_node_alice", "node_token")[0]
    if resume:
        assert command["state"]["resume_session_id"] == "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"
    else:
        assert "resume_session_id" not in command["state"]


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("kind", ["handoff", "rerun"])
@pytest.mark.parametrize("followup", [False, True])
def test_recovery_dispatches_current_user_turn(
    recovery_team_thread, kind, followup, legacy
) -> None:
    client, controller, session, team, reviewer = recovery_team_thread
    expected = session["taskGoal"]
    if followup:
        controller.record_user_message(session["id"], "Add a signup form")
        expected = "Only fix the logout bug now"
        controller.record_user_message(session["id"], expected)
    controller.fail_session(session["id"], "Agent stopped before answering")
    _setup_admin_client(client).patch(f"/api/v1/admin/teams/{team['id']}", json={"enabled": False})
    body = {
        "kind": kind,
        "targetAgentId": reviewer["id"],
        "idempotencyKey": "recover-1",
    }
    endpoint = f"/api/v1/threads/{session['id']}/recoveries"
    if legacy:
        endpoint = "/api/v1/agent-runs"
        body = {
            "sessionId": session["id"],
            "taskGoal": session["taskGoal"],
            "assignments": [{"agentId": reviewer["id"]}],
            "decision": {"kind": kind, "targetAgentId": reviewer["id"]},
            "idempotencyKey": "recover-1",
        }
    response = client.post(endpoint, json=body)
    assert response.status_code == 202, response.text
    command = client.app.state.registry.take_commands("test_node_alice", "node_token")[0]
    assert command["taskGoal"] == expected
    assert command["state"]["task_goal"] == expected
    assert command["state"]["agent_role"] == "reviewer"
    assert command["phase"] == "review"
    if followup:
        assert "Add a signup form" in command["state"]["prior_conversation"]
        assert expected not in command["state"]["prior_conversation"].split("[Handoff work receipt]")[0]
    replay = client.post(endpoint, json=body)
    assert replay.status_code == 202, replay.text
    assert len(replay.json()["agentRuns"]) == 1
    user_messages = [e for e in replay.json()["events"] if e["type"] == "user.message"]
    assert len(user_messages) == (2 if followup else 0)
    assert replay.json()["taskGoal"] == "Build a login page"


@pytest.mark.parametrize("kind", ["handoff", "rerun"])
@pytest.mark.parametrize(
    "verdict,expected",
    [
        (None, "waiting_for_human"),
        ("done", "review"),
        ("continue", "assigned"),
        ("blocked", "waiting_for_human"),
    ],
)
def test_task_recovery_preserves_round_verdict(
    recovery_team_thread, kind, verdict, expected
):
    client, controller, session, _team, reviewer = recovery_team_thread
    registry = client.app.state.registry
    registry.register(
        {
            "sandboxId": "test_node_alice",
            "userId": ALICE,
            "workspaceId": "machine-alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "task-workspaces", "round-result", "handoff-validation", "relay-thread-records"],
            "status": "ready",
        }
    )
    store = client.app.state.task_store
    task = store.create_task(
        {"title": "Unfinished work", "ownerUserId": ALICE, "status": "blocked"}
    )
    routine = store.create_task(
        {"title": "Schedule", "ownerUserId": ALICE, "isRoutine": True}
    )
    reference = store.create_task({"title": "Related work", "ownerUserId": ALICE})
    for item in (task, routine, reference):
        store.link_session(item["id"], session["id"])
    controller.record_collaboration_round_started(
        session["id"],
        {
            "roundId": "source-task-round",
            "collaborationId": "source-work",
            "workScope": {"kind": "task", "taskId": task["id"]},
        },
    )
    routine_before = store.get_task(routine["id"])
    reference_before = store.get_task(reference["id"])
    controller.fail_session(session["id"], "Needs recovery")
    body = {
        "kind": kind,
        "targetAgentId": reviewer["id"],
        "idempotencyKey": "task-recovery",
    }
    endpoint = f"/api/v1/threads/{session['id']}/recoveries"
    response = client.post(endpoint, json=body)
    assert response.status_code == 202, response.text
    assert response.json()["collaborationRounds"][-1]["workScope"] == {
        "kind": "task",
        "taskId": task["id"],
    }
    command = registry.take_commands("test_node_alice", "node_token")[0]

    def complete(turn):
        registry.handle_event(
            "test_node_alice",
            {
                "type": "run.completed",
                "commandId": turn["id"],
                "sessionId": session["id"],
                "runId": turn["runId"],
                "agent": turn["agent"],
                "exitCode": 0,
                "agentLog": "Work remains unless explicitly verified.",
                "leaseId": turn.get("leaseId"),
                **(
                    {"roundResult": {"status": verdict, "note": "Reviewed work"}}
                    if verdict
                    else {}
                ),
            },
            "node_token",
        )

    complete(command)
    if verdict is None:
        # A turn that filed no verdict is asked once to file it.
        [reminder] = registry.take_commands("test_node_alice", "node_token")
        assert reminder["assignmentId"] == command["assignmentId"]
        complete(reminder)
    updated = store.get_task(task["id"])
    assert updated["status"] == expected
    assert command["state"].get("round_result_file")
    if verdict == "continue":
        assert updated["continuationSessionId"] == session["id"]
    assert store.get_task(routine["id"]) == routine_before
    assert store.get_task(reference["id"]) == reference_before
    assert client.post(endpoint, json=body).status_code == 202
    assert store.get_task(task["id"]) == updated


def _waiting_task_thread(recovery_team_thread, *, automation=False):
    from relay.sessions.controller import SessionController

    client, _team_controller, _team_session, _team, reviewer = recovery_team_thread
    # A single-agent thread: a team round would add its own evidence gate.
    controller = SessionController(
        client.app.state.session_store,
        owner_user_id=ALICE,
        owner_agent_id=reviewer["id"],
        daemon_node_id="test_node_alice",
        workspace_layout="thread",
    )
    session = controller.create_session("Rotate the staging keys")
    client.app.state.registry.register(
        {
            "sandboxId": "test_node_alice",
            "userId": ALICE,
            "workspaceId": "machine-alice",
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "task-workspaces", "round-result", "handoff-validation", "relay-thread-records", "work-results"],
            "status": "ready",
        }
    )
    store = client.app.state.task_store
    fields = {"title": "Rotate keys", "ownerUserId": ALICE}
    if automation:
        routine = store.create_task({
            **fields, "isRoutine": True, "routineState": "active", "assignedAgent": "codex",
        })
        task = store.create_triggered_occurrence(
            routine["id"], run_date="2026-10-13", trigger_kind="schedule", depth=0,
            context="",
        )
        assert task and task["sourceRoutineId"] == routine["id"]
    else:
        task = store.create_task(fields)
    store.link_session(task["id"], session["id"])
    controller.record_collaboration_round_started(
        session["id"],
        {
            "roundId": "asking-round",
            "collaborationId": "asking-work",
            "workScope": {"kind": "task", "taskId": task["id"]},
        },
    )
    controller.task_store = store
    controller.task_id = task["id"]
    controller.complete_session(
        session["id"],
        "The round reported it is blocked. Which vault holds the staging key?",
        task_status="waiting_for_human",
        work_outcome="blocked",
    )
    return client, session, store, task


def test_a_waiting_task_records_what_it_is_waiting_for(recovery_team_thread):
    _client, _session, store, task = _waiting_task_thread(recovery_team_thread)

    waiting = store.get_task(task["id"])
    assert waiting["status"] == "waiting_for_human"
    assert waiting["waitingReason"] == (
        "The round reported it is blocked. Which vault holds the staging key?"
    )


def _finish_turns(registry, session_id, round_result):
    while commands := registry.take_commands("test_node_alice", "node_token"):
        command = commands[0]
        registry.handle_event(
            "test_node_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": session_id,
                "runId": command["runId"],
                "agent": command["agent"],
                "exitCode": 0,
                "agentLog": "Asked.",
                "leaseId": command.get("leaseId"),
                "roundResult": round_result,
            },
            "node_token",
        )


def test_a_blocked_round_offers_its_answers_as_choices(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    registry = client.app.state.registry
    sessions = client.app.state.session_store

    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "Use the ops vault.", "idempotencyKey": "answer-1"},
    )
    assert response.status_code == 202, response.text
    _finish_turns(registry, session["id"], {
        "status": "blocked",
        "note": "Rotate staging only, or prod too?",
        "options": ["Staging only", " Staging only ", "Staging and prod", 7],
        "work": {"status": "blocked", "evidence": [], "note": "Rotate staging only, or prod too?"},
    })

    asked = sessions.get_session(session["id"])
    waiting = store.get_task(task["id"])
    assert waiting["status"] == "waiting_for_human"
    # The question is quoted, not the acceptance gate its blocked report tripped.
    assert waiting["waitingReason"] == (
        "The round reported it is blocked. Rotate staging only, or prod too?"
    )
    assert asked["inputOptions"] == ["Staging only", "Staging and prod"]
    assert asked["inputQuestion"] == "Rotate staging only, or prod too?"
    # The step's own blocked report restates the question; it is not a note.
    assert "inputNotes" not in asked
    # The task keeps the question itself, and the thread it waits in.
    question_id = waiting["waitingRequest"]["questionId"]
    assert question_id.startswith("q_")
    assert waiting["waitingRequest"] == {
        "questionId": question_id,
        "kind": "question",
        "inputQuestion": "Rotate staging only, or prod too?",
        "inputOptions": ["Staging only", "Staging and prod"],
    }
    assert waiting["waitingSessionId"] == session["id"]
    # Every surface reads the wait from one projection.
    assert client.get(f"/api/v1/tasks/{task['id']}").json()["awaiting"] == {
        "questionId": question_id,
        "kind": "question",
        "text": "Rotate staging only, or prod too?",
        "options": ["Staging only", "Staging and prod"],
        "notes": [],
        "sessionId": session["id"],
        "resumable": True,
    }

    # Picking one is a reply: it resumes the work and the choices go away.
    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "Staging only", "idempotencyKey": "answer-2", "questionId": question_id},
    )
    assert response.status_code == 202, response.text
    assert response.json()["execution"]["phase"] == "queued"
    assert "inputOptions" not in sessions.get_session(session["id"])
    assert client.get(f"/api/v1/tasks/{task['id']}").json()["awaiting"] is None


def test_an_answer_to_a_replaced_question_is_refused(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    registry = client.app.state.registry
    first = store.get_task(task["id"])["waitingRequest"]["questionId"]

    _reply(client, session["id"], "Use the ops vault.", "answer-1", questionId=first)
    _finish_turns(registry, session["id"], {
        "status": "blocked",
        "note": "Which region?",
        "work": {"status": "blocked", "evidence": [], "note": "Which region?"},
    })
    asked_again = store.get_task(task["id"])
    second = asked_again["waitingRequest"]["questionId"]
    assert second != first

    # A second tab still showing the first question must not answer the second.
    stale = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "Use the ops vault.", "idempotencyKey": "answer-stale", "questionId": first},
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["detail"]["code"] == "question_superseded"
    assert store.get_task(task["id"]) == asked_again

    answered = _reply(client, session["id"], "eu-west", "answer-2", questionId=second)
    assert answered["collaborationRounds"][-1]["workScope"] == {
        "kind": "task", "taskId": task["id"],
    }


def test_an_answer_is_refused_once_the_task_stopped_waiting(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    question_id = store.get_task(task["id"])["waitingRequest"]["questionId"]
    store.update_task(task["id"], {"status": "done"})

    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "Use the ops vault.", "questionId": question_id},
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "question_superseded"


def test_an_answer_cannot_be_a_discussion(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    question_id = store.get_task(task["id"])["waitingRequest"]["questionId"]

    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "What is left?", "intent": "discuss", "questionId": question_id},
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"]["code"] == "answer_requires_accomplish"


@pytest.mark.parametrize(
    "verdict,expected",
    [("done", "review"), ("continue", "assigned"), ("blocked", "waiting_for_human")],
)
@pytest.mark.parametrize("automation", [False, True], ids=["task", "automation"])
def test_replying_to_a_waiting_task_resumes_it(
    recovery_team_thread, verdict, expected, automation,
):
    client, session, store, task = _waiting_task_thread(recovery_team_thread, automation=automation)
    registry = client.app.state.registry

    path = f"/api/v1/threads/{session['id']}/messages"
    answer = {"text": "Use the ops vault.", "idempotencyKey": "answer-1"}
    response = client.post(path, json=answer)

    assert response.status_code == 202, response.text
    assert response.json()["collaborationRounds"][-1]["workScope"] == {
        "kind": "task",
        "taskId": task["id"],
    }
    resumed = store.get_task(task["id"])
    # Queued until the daemon reports the agent running — never still waiting.
    assert resumed["status"] in ("assigned", "running")
    assert "waitingReason" not in resumed
    retry = client.post(path, json=answer)
    assert retry.status_code == 202, retry.text
    transcript = client.app.state.session_store.get_session(session["id"])
    assert [event["text"] for event in transcript["events"] if event["type"] == "user.message"] == [
        answer["text"],
    ]
    # A team round runs its turns in sequence; answer each as it is queued.
    while commands := registry.take_commands("test_node_alice", "node_token"):
        command = commands[0]
        assert command["state"]["task_goal"] == answer["text"]
        registry.handle_event(
            "test_node_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": session["id"],
                "runId": command["runId"],
                "agent": command["agent"],
                "exitCode": 0,
                "agentLog": "Rotated.",
                "leaseId": command.get("leaseId"),
                "roundResult": {
                    "status": verdict,
                    "note": "Rotated keys",
                    "work": {"status": verdict, "evidence": ["vault read ok"], "note": "Rotated keys"},
                },
            },
            "node_token",
        )
    # The answered round's verdict, not the old wait, now decides the task.
    finished = store.get_task(task["id"])
    assert finished["status"] == expected
    if verdict == "blocked":
        assert "Rotated keys" in finished["waitingReason"]


@pytest.mark.parametrize("intent", ["discuss", "review"])
def test_non_action_reply_preserves_a_waiting_task(recovery_team_thread, intent):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    waiting = store.get_task(task["id"])
    registry = client.app.state.registry

    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "Explain the risks before I decide.", "intent": intent},
    )

    assert response.status_code == 202, response.text
    assert response.json()["collaborationRounds"][-1]["workScope"] == {"kind": "thread"}
    assert store.get_task(task["id"]) == waiting
    while commands := registry.take_commands("test_node_alice", "node_token"):
        for command in commands:
            registry.handle_event(
                "test_node_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": session["id"],
                    "runId": command["runId"],
                    "agent": command["agent"],
                    "exitCode": 0,
                    "leaseId": command.get("leaseId"),
                    "agentLog": "Risk assessment complete.",
                    **_successful_work_report(command),
                },
                "node_token",
            )
    assert store.get_task(task["id"]) == waiting


def _reply(client, session_id, text, key, **extra):
    response = client.post(
        f"/api/v1/threads/{session_id}/messages",
        json={"text": text, "idempotencyKey": key, **extra},
    )
    assert response.status_code == 202, response.text
    return response.json()


def test_a_status_question_does_not_orphan_the_wait(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    registry = client.app.state.registry

    asked = _reply(client, session["id"], "What is done so far?", "status-1", intent="discuss")
    assert asked["collaborationRounds"][-1]["workScope"] == {"kind": "thread"}
    _finish_turns(registry, session["id"], {"status": "continue", "note": "Half done"})
    assert store.get_task(task["id"])["status"] == "waiting_for_human"

    # The thread still answers for the task: the wait names it.
    answered = _reply(client, session["id"], "Use the ops vault.", "answer-1")
    assert answered["collaborationRounds"][-1]["workScope"] == {
        "kind": "task", "taskId": task["id"],
    }


def test_an_older_thread_does_not_resume_a_task_waiting_elsewhere(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    store.update_task(task["id"], {
        "status": "waiting_for_human",
        "statusReason": "The round reported it is blocked. Which region?",
        "statusSessionId": "ses_newer_round",
    })
    waiting = store.get_task(task["id"])

    reply = _reply(client, session["id"], "Use the ops vault.", "answer-1")

    assert reply["collaborationRounds"][-1]["workScope"] == {"kind": "thread"}
    assert store.get_task(task["id"]) == waiting


def test_a_finished_step_never_parks_the_task(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    registry = client.app.state.registry
    before = len(store.get_task(task["id"])["events"])

    _reply(client, session["id"], "Use the ops vault.", "answer-1")
    _finish_turns(registry, session["id"], {
        "status": "done",
        "note": "Rotated keys",
        "work": {"status": "done", "evidence": ["vault read ok"], "note": "Rotated keys"},
    })

    statuses = [
        event["status"]
        for event in store.get_task(task["id"])["events"][before:]
        if event["type"] == "task.status"
    ]
    assert statuses[-1] == "review"
    assert "waiting_for_human" not in statuses


def test_a_human_answer_opens_a_fresh_round_budget(recovery_team_thread):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    registry = client.app.state.registry
    store.record_round(task["id"], round_count=5)

    _reply(client, session["id"], "Keep going.", "answer-1")
    _finish_turns(registry, session["id"], {
        "status": "continue",
        "note": "More to do",
        "work": {"status": "continue", "evidence": [], "note": "More to do"},
    })

    resumed = store.get_task(task["id"])
    assert resumed["status"] == "assigned"
    assert resumed["roundCount"] == 1


def test_replying_to_a_finished_task_thread_stays_a_conversation(
    recovery_team_thread,
):
    client, session, store, task = _waiting_task_thread(recovery_team_thread)
    store.update_task(task["id"], {"status": "done"})
    done = store.get_task(task["id"])

    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "Thanks, what changed?", "idempotencyKey": "chat-1"},
    )

    assert response.status_code == 202, response.text
    assert response.json()["collaborationRounds"][-1]["workScope"] == {"kind": "thread"}
    assert store.get_task(task["id"]) == done


def test_recovery_rejects_ambiguous_task_links(recovery_team_thread):
    client, _controller, session, _team, reviewer = recovery_team_thread
    store = client.app.state.task_store
    for title in ("First", "Second"):
        task = store.create_task({"title": title, "ownerUserId": ALICE})
        store.link_session(task["id"], session["id"])
    _login(client, "alice")
    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={
            "kind": "handoff",
            "targetAgentId": reviewer["id"],
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "work_scope_required"
    assert not client.app.state.session_store.get_session(session["id"])["agentRuns"]


@pytest.mark.parametrize(
    "scope,code",
    [
        (
            {"kind": "task", "taskId": "00000000-0000-0000-0000-000000000000"},
            "task_unavailable",
        ),
        ({"kind": "task"}, "work_scope_invalid"),
        ({"kind": "future"}, "work_scope_invalid"),
    ],
)
def test_recovery_rejects_unavailable_work_scope(recovery_team_thread, scope, code):
    client, controller, session, _team, reviewer = recovery_team_thread
    controller.record_collaboration_round_started(
        session["id"],
        {
            "roundId": "source-round",
            "collaborationId": "source-work",
            "workScope": scope,
        },
    )
    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={
            "kind": "handoff",
            "targetAgentId": reviewer["id"],
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == code


def test_message_and_its_recovery_do_not_inherit_task_ownership(recovery_team_thread):
    client, controller, session, _team, reviewer = recovery_team_thread
    registry = client.app.state.registry
    store = client.app.state.task_store
    task = store.create_task({"title": "Task work", "ownerUserId": ALICE})
    store.link_session(task["id"], session["id"])
    before = store.get_task(task["id"])
    controller.record_collaboration_round_started(
        session["id"],
        {
            "roundId": "task-round",
            "collaborationId": "task-work",
            "workScope": {"kind": "task", "taskId": task["id"]},
        },
    )
    for endpoint, body in (
        ("messages", {"text": "Explain the design", "addressAgentId": reviewer["id"]}),
        ("recoveries", {"kind": "handoff", "targetAgentId": reviewer["id"]}),
    ):
        _login(client, "alice")
        response = client.post(f"/api/v1/threads/{session['id']}/{endpoint}", json=body)
        assert response.status_code == 202, response.text
        assert response.json()["collaborationRounds"][-1]["workScope"] == {
            "kind": "thread"
        }
        command = registry.take_commands("test_node_alice", "node_token")[0]
        registry.handle_event(
            "test_node_alice",
            {
                "type": "run.completed",
                "commandId": command["id"],
                "sessionId": session["id"],
                "runId": command["runId"],
                "agent": command["agent"],
                "exitCode": 0,
                **_successful_work_report(command),
                "agentLog": "Explanation",
            },
            "node_token",
        )
        assert store.get_task(task["id"]) == before


@pytest.mark.parametrize(
    "intent,phase",
    [("accomplish", "review"), ("discuss", "discussion"), ("review", "review")],
)
def test_addressed_team_reviewer_keeps_specialization(
    recovery_team_thread, intent, phase
) -> None:
    client, _controller, session, _team, reviewer = recovery_team_thread
    response = client.post(
        f"/api/v1/threads/{session['id']}/messages",
        json={"text": "@Reviewer inspect the change", "intent": intent},
    )
    assert response.status_code == 202, response.text
    command = client.app.state.registry.take_commands("test_node_alice", "node_token")[0]
    assert command["phase"] == phase
    assert command["state"]["agent_role"] == "reviewer"
    assert "Review the accumulated workspace changes" in command["state"]["assignment_brief"]
    request = (
        client.app.state.registry.daemon_store.active_run_request_for_session_any_node(
            session["id"]
        )
    )
    assert [a["agentId"] for a in request["assignments"]] == [reviewer["id"]]


@pytest.mark.parametrize("task_backed", [False, True])
def test_handoff_context_survives_prepared_retry_and_reports_real_execution(
    recovery_team_thread, monkeypatch, task_backed
) -> None:
    from relay.api.computers.daemon_events import daemon_node_event

    client, controller, session, _team, reviewer = recovery_team_thread
    task = None
    if task_backed:
        task = client.app.state.task_store.create_task(
            {
                "title": "Build login",
                "description": "Acceptance: keyboard navigation works.",
                "ownerUserId": ALICE,
            }
        )
        client.app.state.task_store.link_session(task["id"], session["id"])
        controller.record_collaboration_round_started(
            session["id"],
            {
                "roundId": "source",
                "collaborationId": "work",
                "workScope": {"kind": "task", "taskId": task["id"]},
            },
        )
    endpoint = f"/api/v1/threads/{session['id']}/recoveries"
    body = {
        "kind": "handoff",
        "targetAgentId": reviewer["id"],
        "note": "Check accessibility",
        "idempotencyKey": "frozen-handoff",
    }
    with monkeypatch.context() as patch:

        def fail_round(*_args, **_kwargs):
            raise RuntimeError("interrupted round persistence")

        patch.setattr(
            type(controller), "record_collaboration_round_started", fail_round
        )
        with pytest.raises(RuntimeError, match="interrupted round persistence"):
            client.post(endpoint, json=body)
    request = (
        client.app.state.registry.daemon_store.active_run_request_for_session_any_node(
            session["id"]
        )
    )
    frozen = request["state"]["_relay_collaboration_manifest"]["handoffContext"]
    if task:
        client.app.state.task_store.update_task(
            task["id"], {"description": "CHANGED AFTER ACCEPTANCE" * 1000}
        )
    controller.record_user_message(
        session["id"], "A later message must not rewrite accepted work"
    )
    response = client.post(endpoint, json=body)
    assert response.status_code == 202, response.text
    stored = response.json()["collaborationRounds"][-1]["handoffContext"]
    assert stored == frozen
    assert stored["receipt"]["contract"] == {
        "name": "relay.handoff.receipt",
        "version": 1,
    }
    if task:
        assert (
            stored["receipt"]["workDefinition"]["requirements"] == task["description"]
        )
    assert stored["targetAgentId"] == reviewer["id"]
    assert stored["decisionId"] == response.json()["decisions"][-1]["id"]
    registry = client.app.state.registry
    command = registry.take_commands("test_node_alice", "node_token")[0]
    assert command["state"]["task_goal"] == session["taskGoal"]
    assert "[Handoff work receipt]" in command["state"]["prior_conversation"]
    assert "CHANGED AFTER ACCEPTANCE" not in command["state"]["prior_conversation"]
    assert "later message" not in command["state"]["prior_conversation"]
    assert (
        command["state"]["prior_handoff_note"]
        == "[Handoff instruction]\nCheck accessibility"
    )
    assert command["reportExecutionStarted"] is True
    deliveries = [
        e
        for e in client.app.state.session_store.get_session(session["id"])["events"]
        if e["type"] == "collaboration.delivery"
    ]
    assert [e["status"] for e in deliveries] == ["queued"]
    execution = {
        "type": "run.executing",
        "commandId": command["id"],
        "sessionId": session["id"],
        "runId": command["runId"],
        "agent": command["agent"],
        "leaseId": command.get("leaseId"),
    }
    with pytest.raises(PermissionError):
        registry.handle_event(
            "test_node_alice", {**execution, "runId": "wrong-run"}, "node_token"
        )
    assert daemon_node_event(execution) == execution
    for lease_id in (None, "wrong-lease"):
        with pytest.raises(PermissionError):
            registry.handle_event(
                "test_node_alice", {**execution, "leaseId": lease_id}, "node_token"
            )
    registry.handle_event("test_node_alice", execution, "node_token")
    registry.handle_event("test_node_alice", execution, "node_token")
    deliveries = [
        e
        for e in client.app.state.session_store.get_session(session["id"])["events"]
        if e["type"] == "collaboration.delivery"
    ]
    assert [e["status"] for e in deliveries] == ["queued", "running"]


@pytest.mark.parametrize("kind", ["handoff", "rerun"])
def test_compact_recovery_preserves_receipt_and_pages_older_output(recovery_team_thread, monkeypatch, kind):
    from relay.persistence.events import relay_event

    client, controller, session, _team, reviewer = recovery_team_thread
    thread_id = session["id"]
    store = client.app.state.session_store
    run = {"runId": "prior-run", "agent": "codex"}
    controller.record_agent_started(thread_id, run, hydrate=False)
    for seq in range(180):
        store.append_event(thread_id, relay_event("agent.output", thread_id, {
            **run, "stream": "stdout", "sequence": seq, "text": f"Completed step {seq}.",
        }), hydrate_events=False)
    controller.record_agent_completed(thread_id, {}, {
        **run, "status": "completed", "exitCode": 0, "agentLog": "● ready for review",
    })
    endpoint = f"/api/v1/threads/{thread_id}/recoveries"
    body = {"kind": kind, "targetAgentId": reviewer["id"], "idempotencyKey": "compact-recovery"}

    def read_all(*_args, **_kwargs):
        pytest.fail("Compact recovery read the full Thread")

    with monkeypatch.context() as patch:
        patch.setattr(store, "get_session", read_all)
        response = client.post(endpoint + "?view=compact", json=body)
        replay = client.post(endpoint + "?view=compact", json=body)
    assert response.status_code == replay.status_code == 202
    compact = response.json()
    assert compact["eventStart"] > 0
    assert len(compact["events"]) <= 160
    assert "agentLog" not in compact["agentRuns"][0]
    assert compact["execution"]["phase"] == "queued"
    assert replay.json()["collaborationRounds"] == compact["collaborationRounds"]

    full = client.post(endpoint, json=body)
    assert full.status_code == 202
    assert full.json()["eventCount"] == compact["eventCount"]
    assert len(full.json()["events"]) == full.json()["eventCount"]
    assert full.json()["agentRuns"][0]["agentLog"] == "● ready for review"


@pytest.mark.parametrize("variant,accepted", [("legacy", True), ("v2", True), ("missing", False), ("future", False)])
def test_receipt_dispatch_version_compatibility(recovery_team_thread, monkeypatch, variant, accepted):
    from relay.collaboration import request as round_request

    client, _controller, session, _team, reviewer = recovery_team_thread
    capture = round_request.capture_handoff_context

    def versioned(*args, **kwargs):
        context = capture(*args, **kwargs)
        if variant in ("legacy", "v2"):
            context["progressFile"] = f"threads/{session['id']}/HANDOFF.md"
        if variant == "legacy":
            context["contract"]["version"] = 1
            context.pop("receipt")
        elif variant == "v2":
            context["contract"]["version"] = 2
        elif variant == "missing":
            context.pop("receipt")
        else:
            context["receipt"]["contract"]["version"] = 99
        return context

    monkeypatch.setattr(round_request, "capture_handoff_context", versioned)
    if variant in ("legacy", "v2"):
        client.app.state.registry.update_status("test_node_alice", {"capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces"]})
    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={
            "kind": "handoff",
            "targetAgentId": reviewer["id"],
        },
    )
    assert response.status_code == 202, response.text
    assert (response.json()["status"] != "failed") is accepted
    commands = client.app.state.registry.take_commands("test_node_alice", "node_token")
    assert bool(commands) is accepted


@pytest.mark.parametrize("race_point", ["capture", "reservation"])
def test_handoff_rejects_replaced_source_round(recovery_team_thread, monkeypatch, race_point):
    from relay.collaboration import request as round_request

    client, controller, session, _team, reviewer = recovery_team_thread
    registry = client.app.state.registry

    def replace_owner():
        controller.record_collaboration_round_started(
            session["id"],
            {"roundId": "new-owner", "collaborationId": "new-work", "workScope": {"kind": "thread"}},
        )

    if race_point == "capture":
        original = round_request.capture_handoff_context

        def capture(*args, **kwargs):
            context = original(*args, **kwargs)
            replace_owner()
            return context

        monkeypatch.setattr(round_request, "capture_handoff_context", capture)
    else:
        original = registry.daemon_store.create_run_request

        def reserve(*args, **kwargs):
            replace_owner()
            return original(*args, **kwargs)

        monkeypatch.setattr(registry.daemon_store, "create_run_request", reserve)

    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={"kind": "handoff", "targetAgentId": reviewer["id"], "idempotencyKey": "stale-source"},
    )
    assert response.status_code == 409, response.text
    assert "handoff_source_changed" in response.text
    current = client.app.state.session_store.get_session(session["id"])
    assert current["activeRoundId"] == "new-owner"
    assert registry.daemon_store.active_run_request_for_session_any_node(session["id"]) is None
    assert registry.take_commands("test_node_alice", "node_token") == []
    replay = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={"kind": "handoff", "targetAgentId": reviewer["id"], "idempotencyKey": "stale-source"},
    )
    assert replay.status_code == 409, replay.text
    assert "handoff_source_changed" in replay.text


def test_handoff_rejects_replaced_task_generation_and_preserves_rejection(recovery_team_thread, monkeypatch):
    from relay.persistence.events import relay_task_event

    client, controller, session, _team, reviewer = recovery_team_thread
    tasks = client.app.state.task_store
    registry = client.app.state.registry
    task = tasks.create_task({"title": "Owned task", "ownerUserId": ALICE})
    tasks.link_session(task["id"], session["id"])
    controller.record_collaboration_round_started(session["id"], {
        "roundId": "task-source", "collaborationId": "task-work",
        "workScope": {"kind": "task", "taskId": task["id"]},
    })
    original = registry.daemon_store.create_run_request
    newer = []

    def reserve(*args, **kwargs):
        tasks.append_event(task["id"], relay_task_event("task.execution.claimed", task["id"], {
            "requestId": "newer-owner", "expectedRevision": 0,
        }))
        newer.append(tasks.append_event(task["id"], relay_task_event("task.status", task["id"], {"status": "done"})))
        return original(*args, **kwargs)

    monkeypatch.setattr(registry.daemon_store, "create_run_request", reserve)
    endpoint = f"/api/v1/threads/{session['id']}/recoveries"
    body = {"kind": "handoff", "targetAgentId": reviewer["id"], "idempotencyKey": "stale-task"}
    for _ in range(2):
        response = client.post(endpoint, json=body)
        assert response.status_code == 409, response.text
        assert "task_ownership_changed" in response.text
        assert tasks.get_task(task["id"]) == newer[0]
        assert registry.take_commands("test_node_alice", "node_token") == []


def test_handoff_replays_after_its_round_was_recorded(recovery_team_thread, monkeypatch):
    client, _controller, session, _team, reviewer = recovery_team_thread
    registry = client.app.state.registry
    endpoint = f"/api/v1/threads/{session['id']}/recoveries"
    body = {"kind": "handoff", "targetAgentId": reviewer["id"], "idempotencyKey": "recorded-round"}
    with monkeypatch.context() as patch:
        def interrupt(*_args, **_kwargs):
            raise RuntimeError("interrupted activation")

        patch.setattr(registry, "activate_run_request", interrupt)
        with pytest.raises(RuntimeError, match="interrupted activation"):
            client.post(endpoint, json=body)
    before = client.app.state.session_store.get_session(session["id"])
    response = client.post(endpoint, json=body)
    assert response.status_code == 202, response.text
    assert response.json()["activeRoundId"] == before["activeRoundId"]
    assert response.json()["collaborationRevision"] == before["collaborationRevision"]
    assert len(registry.take_commands("test_node_alice", "node_token")) == 1


@pytest.mark.parametrize("capable", [False, True])
@pytest.mark.parametrize("required_capability", ["handoff-validation", "relay-thread-records"])
def test_handoff_requires_runtime_validation(recovery_team_thread, capable, required_capability):
    client, _controller, session, _team, reviewer = recovery_team_thread
    registry = client.app.state.registry
    registry.update_status("test_node_alice", {"capabilities": [
        PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces",
        *(capability for capability in ("handoff-validation", "relay-thread-records")
          if capable or capability != required_capability),
    ]})
    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={"kind": "handoff", "targetAgentId": reviewer["id"]},
    )
    assert response.status_code == 202, response.text
    commands = registry.take_commands("test_node_alice", "node_token")
    if capable:
        assert commands[0]["handoffValidation"] == {
            "contract": {"name": "relay.handoff.validation", "version": 1},
            "assignmentId": commands[0]["assignmentId"],
            "workspaceLayout": "thread", "workspaceSubpath": None, "artifacts": [],
        }
    else:
        assert commands == []
        assert response.json()["status"] == "failed"


@pytest.mark.parametrize("mismatch", [None, "assignment", "workspace"])
def test_handoff_validation_binds_receipt_evidence(recovery_team_thread, monkeypatch, mismatch):
    from relay.collaboration import request as round_request

    client, _controller, session, _team, reviewer = recovery_team_thread
    capture = round_request.capture_handoff_context
    evidence = [{"artifactId": "snapshot", "path": "PROGRESS.md", "sha256": "a" * 64}]

    def captured(*args, **kwargs):
        context = capture(*args, **kwargs)
        context["receipt"]["workspace"]["artifacts"] = evidence
        if mismatch == "assignment":
            context["receipt"]["targetAssignmentId"] = "different"
        if mismatch == "workspace":
            context["receipt"]["workspace"]["layout"] = "node-root"
        return context

    monkeypatch.setattr(round_request, "capture_handoff_context", captured)
    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={"kind": "handoff", "targetAgentId": reviewer["id"]},
    )
    assert response.status_code == 202, response.text
    commands = client.app.state.registry.take_commands("test_node_alice", "node_token")
    if mismatch:
        assert commands == []
        assert response.json()["status"] == "failed"
    else:
        assert commands[0]["handoffValidation"]["artifacts"] == evidence
        evidence[0]["sha256"] = "b" * 64
        assert commands[0]["handoffValidation"]["artifacts"][0]["sha256"] == "a" * 64


def test_recovery_cannot_take_a_task_reserved_by_another_thread(recovery_team_thread):
    client, controller, session, _team, reviewer = recovery_team_thread
    registry = client.app.state.registry
    registry.update_status("test_node_alice", {"maxConcurrentRuns": 4})
    task_store = client.app.state.task_store
    task = task_store.create_task({"title": "Shared task", "ownerUserId": ALICE, "status": "blocked"})
    task_store.link_session(task["id"], session["id"])
    controller.record_collaboration_round_started(session["id"], {
        "roundId": "source-task", "collaborationId": "source-work",
        "workScope": {"kind": "task", "taskId": task["id"]},
    })
    owner_session = controller.create_session("Current task owner")
    owner = registry.daemon_store.create_run_request({
        "nodeId": "test_node_alice", "sessionId": owner_session["id"],
        "taskId": task["id"], "taskGoal": "Shared task", "assignments": [], "state": {},
        "status": "prepared",
    })
    before = client.app.state.session_store.get_session(session["id"])
    response = client.post(
        f"/api/v1/threads/{session['id']}/recoveries",
        json={"kind": "handoff", "targetAgentId": reviewer["id"]},
    )
    assert response.status_code == 409, response.text
    assert "task_ownership_conflict" in response.text
    assert registry.daemon_store.get_run_request(owner["id"])["status"] == "prepared"
    assert client.app.state.session_store.get_session(session["id"])["events"] == before["events"]
    assert task_store.get_task(task["id"])["status"] == "blocked"
    assert registry.take_commands("test_node_alice", "node_token") == []


@pytest.mark.parametrize("source", ["thread", "task"])
@pytest.mark.parametrize("omissions", [0, 1, 2])
@pytest.mark.parametrize("member_reports", [True, False])
def test_default_team_delegates_all_members_then_lead_reviews(monkeypatch, source, omissions, member_reports):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex")
        members = [_agent(client, "alice", name, "claude") for name in ("API", "UI")]
        node_id = "test_node_alice"
        app.state.registry.update_status(node_id, {
            "status": "ready", "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "task-workspaces", "round-result", "work-results"],
        })
        team = _setup_admin_client(client).post("/api/v1/admin/teams", json={
            "ownerUserId": ALICE, "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], *[member["id"] for member in members]],
        }).json()["team"]
        team = app.state.team_store.update_team(team["id"], {"collaborationStyle": "lead_led"})
        _login(client, "alice")
        task = None
        if source == "task":
            task = _routine_run(app, {
                "title": "Deliver feature", "ownerUserId": ALICE, "assigneeUserId": ALICE,
                "assignedTeamId": team["id"], "acceptancePolicy": "automatic",
            })
            started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        else:
            started = client.post("/api/v1/agent-runs", json={"taskGoal": "Deliver feature", "teamId": team["id"]})
        assert started.status_code == 202, started.text
        [coordinator] = app.state.registry.take_commands(node_id, "node_token")
        session_id = coordinator["sessionId"]
        assert coordinator["logicalAgentId"] == lead["id"]
        assert all(item["required"] for item in coordinator["state"]["team_plan_candidates"])

        def finish(command, work):
            _mark_executing(app, node_id, command)
            app.state.registry.handle_event(node_id, {
                "type": "run.completed", "commandId": command["id"], "sessionId": session_id,
                "runId": command["runId"], "agent": command["agent"], "exitCode": 0,
                **({"roundResult": {"status": "done", "work": work}} if work else {}),
            }, "node_token")

        good = {"status": "done", "evidence": ["Focused validation passed"]}
        plan = [{
            "agentId": member["id"], "objective": f"Implement {member['displayName']}",
            "acceptanceCriteria": ["Feature works"], "expectedOutputs": ["Implementation and tests"],
        } for member in members]
        if omissions:
            finish(coordinator, {**good, "plan": plan[:1]})
            [retry] = app.state.registry.take_commands(node_id, "node_token")
            assert retry["logicalAgentId"] == lead["id"]
            assert retry["state"]["team_plan_candidates"] == coordinator["state"]["team_plan_candidates"]
            assert members[1]["id"] in retry["state"]["repair_note"]
            coordinator = retry
        finish(coordinator, {**good, "plan": plan[:1] if omissions == 2 else plan})
        if omissions == 2:
            assert app.state.registry.take_commands(node_id, "node_token") == []
            stopped = app.state.session_store.get_session(session_id)
            assert stopped["workOutcome"] == "blocked"
            assert "omitted a required" in stopped["finalOutcome"]
            assert "without reporting" not in stopped["finalOutcome"]
            if task:
                assert app.state.task_store.get_task(task["id"])["status"] != "done"
            return
        for index, member in enumerate(members):
            [command] = app.state.registry.take_commands(node_id, "node_token")
            assert command["logicalAgentId"] == member["id"]
            assert command["state"]["assignment_brief"].startswith(f"Implement {member['displayName']}")
            finish(command, good if member_reports or index else None)
            if not (member_reports or index):
                # A step that filed nothing is asked once to file it.
                [reminder] = app.state.registry.take_commands(node_id, "node_token")
                assert reminder["logicalAgentId"] == member["id"]
                finish(reminder, None)
        [final] = app.state.registry.take_commands(node_id, "node_token")
        assert final["logicalAgentId"] == lead["id"]
        assert "Review every delegated contribution" in final["state"]["assignment_brief"]
        assert len(final["state"]["work_predecessor_results"]) == 3
        if not member_reports:
            assert any(
                item["status"] == "missing"
                for item in final["state"]["work_predecessor_results"].values()
            )
        if task:
            assert app.state.task_store.get_task(task["id"])["status"] != "done"
        finish(final, good)
        assert app.state.registry.take_commands(node_id, "node_token") == []
        assert app.state.session_store.get_session(session_id)["status"] == "completed"
        assert app.state.session_store.get_session(session_id)["workOutcome"] == (
            "reported_done" if member_reports else "blocked"
        )
        if task:
            assert app.state.task_store.get_task(task["id"])["status"] == (
                "done" if member_reports else "waiting_for_human"
            )


@pytest.mark.parametrize("new_thread", [False, True])
@pytest.mark.parametrize("disabled_member", [None, "lead", "builder", "reviewer"])
@pytest.mark.parametrize("builder_reports", [True, False])
def test_team_message_defaults_to_build_review(monkeypatch, new_thread, disabled_member, builder_reports) -> None:
    from relay.sessions.controller import SessionController

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex", role="planner")
        builder = _agent(client, "alice", "Builder", "claude")
        reviewer = _agent(client, "alice", "Reviewer", "codex", role="reviewer")
        node_id = "test_node_alice"
        app.state.registry.register({
            "sandboxId": node_id, "userId": ALICE, "workspaceId": "machine-alice",
            "token": "node_token", "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "round-result", "work-results"], "status": "ready",
        })
        team = _setup_admin_client(client).post("/api/v1/admin/teams", json={
            "ownerUserId": ALICE, "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], builder["id"], reviewer["id"]],
        }).json()["team"]
        controller = SessionController(
            app.state.session_store,
            owner_user_id=ALICE,
            owner_agent_id=lead["id"],
            team_id=team["id"],
            daemon_node_id=node_id,
            workspace_layout="thread",
        )
        session = controller.create_session("Fix it")
        if disabled_member:
            disabled = {"lead": lead, "builder": builder, "reviewer": reviewer}[disabled_member]
            changed = _setup_admin_client(client).patch(
                f"/api/v1/admin/agents/{disabled['id']}", json={"enabled": False},
            )
            assert changed.status_code == 200, changed.text
        _login(client, "alice")

        response = client.post(
            "/api/v1/agent-runs" if new_thread else f"/api/v1/threads/{session['id']}/messages",
            json={"taskGoal": "Fix it", "teamId": team["id"]}
            if new_thread else {"text": "Fix it"},
        )
        if disabled_member in ("builder", "reviewer"):
            assert response.status_code == 409, response.text
            assert "agent_disabled" in response.text
            assert app.state.registry.take_commands(node_id, "node_token") == []
            return
        assert response.status_code == 202, response.text
        if new_thread:
            session = response.json()
            assert session["collaborationRounds"][-1]["style"] == "build_review"
        [implementer_command] = app.state.registry.take_commands(node_id, "node_token")
        assert implementer_command["logicalAgentId"] == builder["id"]
        _mark_executing(app, node_id, implementer_command)
        app.state.registry.handle_event(
            node_id,
            {
                "type": "run.completed",
                "commandId": implementer_command["id"],
                "sessionId": session["id"],
                "runId": implementer_command["runId"],
                "agent": implementer_command["agent"],
                "exitCode": 0,
                **(_successful_work_report(implementer_command) if builder_reports else {}),
            },
            "node_token",
        )
        if not builder_reports:
            # A step that filed nothing is asked once to file it.
            [reminder] = app.state.registry.take_commands(node_id, "node_token")
            assert reminder["logicalAgentId"] == builder["id"]
            _mark_executing(app, node_id, reminder)
            app.state.registry.handle_event(node_id, {
                "type": "run.completed", "commandId": reminder["id"],
                "sessionId": session["id"], "runId": reminder["runId"],
                "agent": reminder["agent"], "exitCode": 0,
            }, "node_token")
        [reviewer_command] = app.state.registry.take_commands(node_id, "node_token")
        assert reviewer_command["logicalAgentId"] == reviewer["id"]
        assert reviewer_command["state"]["team_phase"] == "review"
        if not builder_reports:
            predecessor = reviewer_command["state"]["work_predecessor_results"]
            assert next(iter(predecessor.values()))["status"] == "missing"
            _mark_executing(app, node_id, reviewer_command)
            app.state.registry.handle_event(
                node_id,
                {
                    "type": "run.completed",
                    "commandId": reviewer_command["id"],
                    "sessionId": session["id"],
                    "runId": reviewer_command["runId"],
                    "agent": reviewer_command["agent"],
                    "exitCode": 0,
                    **_successful_work_report(reviewer_command),
                },
                "node_token",
            )
            assert app.state.session_store.get_session(session["id"])["workOutcome"] == "blocked"
        updated = app.state.session_store.get_session(session["id"])
        assert updated["collaborationRounds"][-1]["style"] == "build_review"


def test_pipeline_continues_to_final_specialist_after_missing_member_report(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex", role="planner")
        builder = _agent(client, "alice", "Builder", "claude", role="implementer")
        reviewer = _agent(client, "alice", "Reviewer", "codex", role="reviewer")
        node_id = "test_node_alice"
        app.state.registry.register({
            "sandboxId": node_id, "userId": ALICE, "workspaceId": "machine-alice",
            "token": "node_token", "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "round-result", "work-results"],
            "status": "ready",
        })
        team = app.state.team_store.create_team(ALICE, {
            "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], builder["id"], reviewer["id"]],
            "collaborationStyle": "pipeline",
        })
        _login(client, "alice")
        with monkeypatch.context() as legacy:
            legacy.setattr("relay.collaboration.roster.require_selectable_workflow", lambda _: None)
            response = client.post("/api/v1/agent-runs", json={"taskGoal": "Fix it", "teamId": team["id"]})
        assert response.status_code == 202, response.text
        session_id = response.json()["id"]

        def finish(command, report):
            _mark_executing(app, node_id, command)
            app.state.registry.handle_event(node_id, {
                "type": "run.completed", "commandId": command["id"],
                "sessionId": session_id, "runId": command["runId"],
                "agent": command["agent"], "exitCode": 0,
                **(_successful_work_report(command) if report else {}),
            }, "node_token")

        [plan] = app.state.registry.take_commands(node_id, "node_token")
        assert plan["logicalAgentId"] == lead["id"]
        finish(plan, True)
        [build] = app.state.registry.take_commands(node_id, "node_token")
        assert build["logicalAgentId"] == builder["id"]
        finish(build, False)
        # A step that filed nothing is asked once to file it.
        [reminder] = app.state.registry.take_commands(node_id, "node_token")
        assert reminder["logicalAgentId"] == builder["id"]
        finish(reminder, False)
        [review] = app.state.registry.take_commands(node_id, "node_token")
        assert review["logicalAgentId"] == reviewer["id"]
        assert review["state"]["work_kind"] == "review"
        # The reminder spoke to the builder's turn only.
        assert "repair_note" not in review["state"]
        assert any(item["status"] == "missing" for item in review["state"]["work_predecessor_results"].values())
        finish(review, True)
        assert app.state.registry.take_commands(node_id, "node_token") == []
        assert app.state.session_store.get_session(session_id)["workOutcome"] == "blocked"


def test_message_style_is_validated(monkeypatch) -> None:
    from relay.sessions.controller import SessionController

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        _user(client, "alice")
        lead = _agent(client, "alice", "Lead", "codex", role="planner")
        builder = _agent(client, "alice", "Builder", "claude")
        reviewer = _agent(client, "alice", "Reviewer", "codex", role="reviewer")
        node_id = "test_node_alice"
        app.state.registry.register({
            "sandboxId": node_id, "userId": ALICE, "workspaceId": "machine-alice",
            "token": "node_token", "workspacePath": "/workspace/alice", "protocolVersion": 1,
            "supportedAgents": ["codex", "claude"],
            "capabilities": [PROJECT_CAPABILITY, "workspace-scope", "thread-workspaces", "round-result", "work-results"], "status": "ready",
        })
        team = _setup_admin_client(client).post("/api/v1/admin/teams", json={
            "ownerUserId": ALICE, "name": "Delivery", "leadAgentId": lead["id"],
            "memberAgentIds": [lead["id"], builder["id"], reviewer["id"]],
        }).json()["team"]
        team_session = SessionController(
            app.state.session_store,
            owner_user_id=ALICE,
            owner_agent_id=lead["id"],
            team_id=team["id"],
            daemon_node_id=node_id,
            workspace_layout="thread",
        ).create_session("Fix it")
        solo_session = SessionController(
            app.state.session_store,
            owner_user_id=ALICE,
            owner_agent_id=builder["id"],
            daemon_node_id=node_id,
            workspace_layout="thread",
        ).create_session("Fix it too")

        _login(client, "alice")
        invalid_style = client.post(
            f"/api/v1/threads/{team_session['id']}/messages",
            json={"text": "x", "style": "debate"},
        )
        assert invalid_style.status_code == 400
        assert "style must be one of" in invalid_style.json()["detail"]["message"]
        invalid_new_style = client.post("/api/v1/agent-runs", json={
            "taskGoal": "x", "teamId": team["id"], "style": "debate",
        })
        assert invalid_new_style.status_code == 400
        assert "style must be one of" in invalid_new_style.text
        for url, payload in [
            ("/api/v1/agent-runs", {"taskGoal": "x", "teamId": team["id"], "style": "solo"}),
            (f"/api/v1/threads/{team_session['id']}/messages", {"text": "x", "style": "solo"}),
        ]:
            rejected_solo = client.post(url, json=payload)
            assert rejected_solo.status_code == 400
            assert "style must be one of" in rejected_solo.text
        styled_single_agent = client.post("/api/v1/agent-runs", json={
            "taskGoal": "x", "assignments": [{"agentId": builder["id"]}], "style": "build_review",
        })
        assert styled_single_agent.status_code == 400
        assert "Collaboration style applies to team work requests only." in styled_single_agent.text

        discuss_with_style = client.post(
            f"/api/v1/threads/{team_session['id']}/messages",
            json={"text": "x", "intent": "discuss", "style": "build_review"},
        )
        assert discuss_with_style.status_code == 400
        assert (
            "Collaboration style applies to team work requests only."
            in discuss_with_style.json()["detail"]["message"]
        )

        addressed_with_style = client.post(
            f"/api/v1/threads/{team_session['id']}/messages",
            json={"text": "x", "addressAgentIds": [lead["id"]], "style": "build_review"},
        )
        assert addressed_with_style.status_code == 400
        assert (
            "Collaboration style applies to team work requests only."
            in addressed_with_style.json()["detail"]["message"]
        )

        solo_thread_with_style = client.post(
            f"/api/v1/threads/{solo_session['id']}/messages",
            json={"text": "x", "style": "build_review"},
        )
        assert solo_thread_with_style.status_code == 400
        assert (
            "Collaboration style applies to team work requests only."
            in solo_thread_with_style.json()["detail"]["message"]
        )

        lead_led = client.post(
            f"/api/v1/threads/{team_session['id']}/messages",
            json={"text": "x", "style": "lead_led"},
        )
        assert (lead_led.status_code, lead_led.json()["detail"]["code"]) == (409, "workflow_retired")
        assert app.state.registry.take_commands(node_id, "node_token") == []
