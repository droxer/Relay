from datetime import UTC, datetime, timedelta
from hashlib import sha256
from json import dumps
from uuid import uuid4

import pytest

from task_setup import mark_task_ready
from automation_helpers import DAILY_TRIGGERS
from test_scheduled_workflows import occurrence_of, tick
from test_task_workflows import take
from test_team_workflows import workflow_world
from test_unified_workflows import unified_world
from test_workflow_progression import finish


@pytest.mark.parametrize("workflow_id", ["preset:build_review", "preset:lead_led", "preset:pipeline"])
def test_project_retires_predefined_workflow_choices(monkeypatch, workflow_id):
    with unified_world(monkeypatch) as (_, client, _, _, project, _):
        project_id = project["id"]
        assert client.get(f"/api/v1/workflows?view=choices&projectId={project_id}").json() == {"workflows": []}
        task = client.post("/api/v1/tasks", json={
            "title": "New task", "projectId": project_id, "assignedWorkflowId": workflow_id,
        })
        assert (task.status_code, task.json()["detail"]) == (409, "workflow_retired")
        run = client.post(f"/api/v1/workflows/{workflow_id}/runs", json={
            "projectId": project_id, "taskGoal": "New run", "requestId": str(uuid4()),
        })
        assert (run.status_code, run.json()["detail"]) == (409, "workflow_retired")
        change = client.patch(f"/api/v1/projects/{project_id}", json={
            "expectedVersion": project["version"], "predefinedWorkflowChange": {"workflowId": workflow_id, "agentIds": None},
        })
        assert (change.status_code, change.json()["detail"]) == (400, "workflow_retired")


def saved_project_task(app, client, project, workflow_id, *, title="Deliver and verify", **fields):
    created = client.post("/api/v1/tasks", json={
        "title": title, "projectId": project["id"], "assignedAgentId": project["leadAgentId"], **fields,
    })
    assert created.status_code == 201, created.text
    return app.state.task_store.update_task(created.json()["id"], {
        "assignedWorkflowId": workflow_id, "assignedAgentId": None, "assignedAgent": None,
    })


def legacy_project_selection(app, project, style, **selection):
    return app.state.project_store.update_project(project["id"], {
        "predefinedWorkflows": {style: selection} if selection else {},
    }, expected_version=project["version"])


def start_saved_project_task(client, task):
    return client.post(f"/api/v1/tasks/{task['id']}/runs", json={})


def test_project_workflow_can_replay_an_accepted_predefined_run(monkeypatch):
    with unified_world(monkeypatch) as (app, client, _, _, project, _):
        workflow_id = "preset:build_review"
        task = saved_project_task(app, client, project, workflow_id)
        run = start_saved_project_task(client, task)
        assert run.status_code == 202, run.text
        session = run.json()["session"]
        owner = project["ownerUserId"]
        request_id = str(uuid4())
        body = {"projectId": project["id"], "taskGoal": task["title"], "requestId": request_id}

        def replay(key, actor, *, expected_fingerprint, hydrate):
            assert key == dumps(["relay.project.preset", owner, workflow_id, request_id])
            assert expected_fingerprint == sha256(dumps([body["projectId"], body["taskGoal"]]).encode()).hexdigest()
            assert actor == owner and hydrate is False
            return app.state.session_store.get_session_header(session["id"])

        monkeypatch.setattr(app.state.backend, "idempotent_run", replay)
        response = client.post(f"/api/v1/workflows/{workflow_id}/runs", json=body)
        assert response.status_code == 201, response.text
        assert response.json()["id"] == session["id"]


@pytest.mark.parametrize(
    "style,lead_role,member_role,order,kinds",
    [
        ("build_review", "reviewer", "implementer", (1, 0), ("implementation", "synthesis")),
        ("build_review", "tester", "fixer", (1, 0), ("implementation", "synthesis")),
        ("pipeline", "tester", "implementer", (1, 0), ("implementation", "verification")),
        ("lead_led", "planner", "implementer", (0, 1, 0), ("coordination", "implementation", "synthesis")),
        ("build_review", "fixer", "implementer", (0,), ("synthesis",)),
        ("lead_led", "planner", "implementer", (0,), ("synthesis",)),
    ],
)
def test_project_preset_runs_on_its_roster(monkeypatch, style, lead_role, member_role, order, kinds):
    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        lead, member = project["members"]
        updated_agent = client.patch(f"/api/v1/agents/{lead['agentId']}", json={"defaultRole": lead_role})
        assert updated_agent.status_code == 200, updated_agent.text
        updated_member = client.patch(f"/api/v1/agents/{member['agentId']}", json={
            "defaultRole": member_role, "roleLevel": "senior",
        })
        assert updated_member.status_code == 200, updated_member.text
        app.state.project_store.update_project(project["id"], {
            "members": [lead, {**member, "enabled": len(order) > 1}],
        }, expected_version=project["version"])
        workflow_id = f"preset:{style}"
        task = saved_project_task(app, client, project, workflow_id)
        response = start_saved_project_task(client, task)
        assert response.status_code == 202, response.text
        session = response.json()["session"]
        assert session["projectId"] == project["id"]
        assert session["workspaceLayout"] == "project"
        assert not session.get("teamId")
        round_info, = session["collaborationRounds"]
        assert "teamSnapshot" not in round_info
        assert round_info["projectSnapshot"]["workflowId"] == workflow_id
        assert round_info["strategy"] == "coordinate"
        if style == "build_review" and len(order) == 1:
            assert round_info["style"] == "solo"
            assert round_info["styleFallbackFrom"] == style
        else:
            assert round_info["style"] == style
        registry = app.state.registry
        for member_index, kind in zip(order, kinds, strict=True):
            command, = take(registry, node)
            assert command["sessionId"] == session["id"]
            assert command["logicalAgentId"] == payload["memberAgentIds"][member_index]
            assert command["state"]["agent_role"] == (lead_role, member_role)[member_index]
            if member_index == 1:
                assert command["state"]["agent_role_level"] == "senior"
            assert command["state"]["work_kind"] == kind
            work = {"status": "done", "evidence": ["Verified in the Project workspace"]}
            if kind == "coordination":
                candidate, = command["state"]["team_plan_candidates"]
                work["plan"] = [{
                    "agentId": candidate["agentId"], "objective": "Implement the requested change",
                    "acceptanceCriteria": ["Feature works"], "expectedOutputs": ["Validated change"],
                }]
            finish(registry, node, command, {}, roundResult={"status": "done", "work": work})
        final = app.state.session_store.get_session(session["id"])
        assert final["status"] == "completed", final.get("workOutcome")
        assert take(registry, node) == []
        assert app.state.team_store.list_teams() == []


def test_saved_pipeline_task_and_automation_dispatch(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        selected_agent_id = payload["memberAgentIds"][1]
        project_url = f"/api/v1/projects/{project['id']}"
        refused = client.patch(project_url, json={
            "expectedVersion": project["version"],
            "predefinedWorkflowChange": {"workflowId": "preset:pipeline", "agentIds": [selected_agent_id]},
        })
        assert (refused.status_code, refused.json()["detail"]) == (400, "workflow_retired")
        project = app.state.project_store.update_project(project["id"], {
            "predefinedWorkflows": {"pipeline": {"agentIds": [selected_agent_id]}},
        }, expected_version=project["version"])
        assert client.get(project_url).json()["project"]["predefinedWorkflows"] == project["predefinedWorkflows"]
        fields = {"projectId": project["id"], "assignedWorkflowId": "preset:pipeline"}
        refused = client.post("/api/v1/tasks", json={**fields, "title": "New Pipeline"})
        assert (refused.status_code, refused.json()["detail"]) == (409, "workflow_retired")
        created = client.post("/api/v1/tasks", json={
            "title": "Manual Pipeline", "projectId": project["id"], "assignedAgentId": payload["leadAgentId"],
        })
        assert created.status_code == 201, created.text
        path = f"/api/v1/tasks/{created.json()['id']}"
        refused = client.patch(path, json={"assignedWorkflowId": "preset:pipeline"})
        assert (refused.status_code, refused.json()["detail"]) == (409, "workflow_retired")
        app.state.task_store.update_task(created.json()["id"], {
            "assignedWorkflowId": "preset:pipeline", "assignedAgentId": None,
        })
        updated = client.patch(path, json={"title": "Rename the saved Pipeline"})
        assert updated.status_code == 200, updated.text
        assert not updated.json().get("assignedAgentId")
        assert updated.json()["assignedWorkflowId"] == "preset:pipeline"
        started = client.post(path + "/runs", json={})
        assert started.status_code == 202, started.text
        manual = started.json()["session"]
        assert manual["collaborationRounds"][-1]["style"] == "pipeline"
        assert not manual.get("teamId")
        command, = take(app.state.registry, node)
        assert command["logicalAgentId"] == selected_agent_id
        finish(app.state.registry, node, command, {})
        assert take(app.state.registry, node) == []

        app.state.project_store.update_project(project["id"], {
            "predefinedWorkflows": {"pipeline": {"agentIds": list(reversed(payload["memberAgentIds"]))}},
        }, expected_version=project["version"])
        routine_fields = {
            **fields, "title": "Daily Pipeline", "isRoutine": True,
            "routineState": "active", "routineTriggers": DAILY_TRIGGERS,
        }
        refused = client.post("/api/v1/tasks", json=routine_fields)
        assert (refused.status_code, refused.json()["detail"]) == (409, "workflow_retired")
        routine = saved_project_task(app, client, project, "preset:pipeline",
                                     **{key: value for key, value in routine_fields.items()
                                        if key not in ("projectId", "assignedWorkflowId")})
        routine_id = routine["id"]
        saved = client.patch(f"/api/v1/tasks/{routine_id}", json={"title": "Rename the saved Automation"})
        assert saved.status_code == 200, saved.text
        assert saved.json()["assignedWorkflowId"] == "preset:pipeline"
        app.state.task_scheduler.automations.tick(datetime.now(UTC) + timedelta(days=2))
        assert tick(app).dispatched == 1
        occurrence = occurrence_of(app, routine_id)
        assert occurrence["assignedWorkflowId"] == "preset:pipeline"
        session_id, = occurrence["linkedSessionIds"]
        session = app.state.session_store.get_session(session_id)
        round_info, = session["collaborationRounds"]
        assert round_info["style"] == "pipeline"
        assert round_info["strategy"] == "coordinate"
        assert "teamSnapshot" not in round_info
        assert round_info["projectSnapshot"]["participantAgentIds"] == payload["memberAgentIds"]
        for agent_id in payload["memberAgentIds"]:
            command, = take(app.state.registry, node)
            assert command["logicalAgentId"] == agent_id
            finish(app.state.registry, node, command, {}, roundResult={
                "status": "done", "work": {"status": "done", "evidence": ["Verified in the Project workspace"]},
            })
        assert take(app.state.registry, node) == []


def test_saved_project_workflow_requires_an_enabled_lead(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, _):
        saved = saved_project_task(app, client, project, "preset:lead_led")
        ready = mark_task_ready(client, saved)
        lead, other = project["members"]
        app.state.project_store.update_project(project["id"], {
            "members": [{**lead, "enabled": False}, other],
        }, expected_version=project["version"])
        tick(app)
        blocked = app.state.task_store.get_task(ready["id"])
        assert blocked["status"] == "blocked"
        assert blocked["attention"]["code"] == "project_lead_required"
        assert take(app.state.registry, node) == []


def test_saved_project_workflow_keeps_selected_agents_and_prunes_removed_members(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, _):
        url = f"/api/v1/projects/{project['id']}"
        _, member = project["members"]
        selection = {"agentIds": [member["agentId"]]}
        record = legacy_project_selection(app, project, "build_review", **selection)
        listed = client.get("/api/v1/projects").json()["projects"]
        assert next(item for item in listed if item["id"] == project["id"])["predefinedWorkflows"] == {"build_review": selection}
        task = saved_project_task(app, client, project, "preset:build_review")
        started = start_saved_project_task(client, task)
        assert started.status_code == 202, started.text
        thread = started.json()["session"]
        round_info, = thread["collaborationRounds"]
        assert round_info["projectSnapshot"]["participantAgentIds"] == [member["agentId"]]
        registry = app.state.registry
        command, = take(registry, node)
        assert command["sessionId"] == thread["id"]
        assert command["logicalAgentId"] == member["agentId"]
        finish(registry, node, command, {})
        assert app.state.session_store.get_session(thread["id"])["status"] == "completed"
        assert take(registry, node) == []

        disabled = client.patch(url, json={
            "expectedVersion": record["version"],
            "memberChange": {"op": "update", "agentId": member["agentId"], "fields": {"enabled": False}},
        })
        assert disabled.status_code == 200, disabled.text
        record = disabled.json()["project"]
        assert record["predefinedWorkflows"] == {"build_review": selection}
        removed = client.patch(url + "?view=member-update", json={
            "expectedVersion": record["version"], "memberChange": {"op": "remove", "agentId": member["agentId"]},
        })
        assert removed.status_code == 200, removed.text
        assert removed.json()["project"]["predefinedWorkflows"] == {}


def test_project_build_review_required_reviewer_blocks_and_can_retry(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, _):
        lead, reviewer = project["members"]
        registry = app.state.registry
        workflow_id = "preset:build_review"
        configured = legacy_project_selection(app, project, "build_review",
                                              agentIds=[lead["agentId"]], requireIndependentReview=True)
        created = saved_project_task(app, client, project, workflow_id, title="Needs a reviewer")
        ready = mark_task_ready(client, created)
        routine = saved_project_task(app, client, project, workflow_id, title="Daily review", isRoutine=True,
                                     routineState="active", routineTriggers=DAILY_TRIGGERS)
        app.state.task_scheduler.automations.tick(datetime.now(UTC) + timedelta(days=2))
        tick(app)
        tasks = [app.state.task_store.get_task(ready["id"]), occurrence_of(app, routine["id"])]
        for task in tasks:
            assert task["status"] == "blocked"
            assert task["attention"]["code"] == "project_reviewer_required"
            assert not task.get("linkedSessionIds")
        assert take(registry, node) == []

        # A policy-only selection follows the enabled roster.
        legacy_project_selection(app, configured, "build_review", agentIds=None, requireIndependentReview=True)
        task = saved_project_task(app, client, project, workflow_id)
        started = start_saved_project_task(client, task)
        assert started.status_code == 202, started.text
        thread = started.json()["session"]
        assert thread["collaborationRounds"][0]["projectSnapshot"]["requireIndependentReview"] is True
        builder_command, = take(registry, node)
        assert builder_command["logicalAgentId"] == lead["agentId"]
        finish(registry, node, builder_command, {})
        assert app.state.session_store.get_session(thread["id"])["status"] == "running"
        review_command, = take(registry, node)
        assert review_command["logicalAgentId"] == reviewer["agentId"]
        assert review_command["state"]["team_phase"] == "review"
        finish(registry, node, review_command, {})
        assert app.state.session_store.get_session(thread["id"])["status"] == "completed"
        assert take(registry, node) == []


@pytest.mark.parametrize("kind,target_index,legacy", [
    ("rerun", 0, False), ("handoff", 0, False), ("handoff", 1, False), ("handoff", 1, True),
])
def test_project_build_review_recovery_keeps_independent_review(monkeypatch, kind, target_index, legacy):
    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        registry = app.state.registry
        registry.update_status(node["id"], {"capabilities": [
            *registry.get(node["id"])["capabilities"], "handoff-validation", "relay-thread-records",
        ]})
        configured = legacy_project_selection(app, project, "build_review", agentIds=None, requireIndependentReview=True)
        task = saved_project_task(app, client, project, "preset:build_review", title="Needs independent review")
        started = start_saved_project_task(client, task)
        assert started.status_code == 202, started.text
        sid = started.json()["session"]["id"]
        [first] = take(registry, node)
        finish(registry, node, first, {}, exitCode=1)
        assert app.state.task_store.get_task(task["id"])["status"] == "blocked"

        target_id = payload["memberAgentIds"][target_index]
        decision = {"kind": kind, "targetAgentId": target_id}
        if legacy:
            legacy_project_selection(app, configured, "build_review")
            recovery = client.post("/api/v1/agent-runs", json={
                "taskGoal": task["title"], "sessionId": sid, "assignments": [{"agentId": target_id}],
                "decision": decision, "idempotencyKey": "retry-required-review",
            })
        else:
            recovery = client.post(f"/api/v1/threads/{sid}/recoveries", json={
                **decision, "idempotencyKey": "retry-required-review",
            })
        assert recovery.status_code == 202, recovery.text
        assert recovery.json()["collaborationRounds"][-1]["projectSnapshot"]["requireIndependentReview"] is True
        [builder] = take(registry, node)
        assert builder["logicalAgentId"] == target_id
        assert ("handoffValidation" in builder) == (kind == "handoff")
        finish(registry, node, builder, {})
        assert app.state.task_store.get_task(task["id"])["status"] == "running"
        [review] = take(registry, node)
        assert review["logicalAgentId"] == payload["memberAgentIds"][1 - target_index]
        assert review["state"]["team_phase"] == "review"
        assert "handoffValidation" not in review
        finish(registry, node, review, {})
        assert app.state.task_store.get_task(task["id"])["status"] in ("review", "done")
        assert take(registry, node) == []


def test_project_preset_stops_before_dispatching_removed_reviewer(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, _):
        project = legacy_project_selection(app, project, "build_review", agentIds=None, requireIndependentReview=True)
        task = saved_project_task(app, client, project, "preset:build_review")
        response = start_saved_project_task(client, task)
        assert response.status_code == 202, response.text
        registry = app.state.registry
        [builder] = take(registry, node)
        reviewer_id = next(m["agentId"] for m in project["members"] if m["agentId"] != builder["logicalAgentId"])
        changed = client.patch(f"/api/v1/projects/{project['id']}", json={
            "expectedVersion": project["version"],
            "memberChange": {"op": "update", "agentId": reviewer_id, "fields": {"enabled": False}},
        })
        assert changed.status_code == 200, changed.text
        finish(registry, node, builder, {})
        assert take(registry, node) == []
        session = app.state.session_store.get_session(builder["sessionId"])
        assert session["status"] == "failed"
        assert session["finalOutcome"] == "project_agent_not_member"
        refused = client.post(f"/api/v1/threads/{session['id']}/recoveries", json={
            "kind": "rerun", "targetAgentId": builder["logicalAgentId"],
        })
        assert refused.status_code == 409, refused.text
        assert refused.json()["detail"]["code"] == "project_reviewer_required"
        assert take(registry, node) == []


def test_handoff_receipt_records_the_source_thread_boundary(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        registry = app.state.registry
        registry.update_status(node["id"], {"capabilities": [
            *registry.get(node["id"])["capabilities"], "handoff-validation", "relay-thread-records",
        ]})
        requester, receiver = payload["memberAgentIds"]
        started = client.post("/api/v1/agent-runs", json={
            "taskGoal": "Build", "projectId": project["id"], "assignments": [{"agentId": requester}],
        })
        assert started.status_code == 202, started.text
        [first] = take(registry, node)
        finish(registry, node, first, {})
        before = app.state.session_store.get_session(first["sessionId"])
        recovery = client.post(f"/api/v1/threads/{first['sessionId']}/recoveries", json={
            "kind": "handoff", "targetAgentId": receiver,
        })
        assert recovery.status_code == 202, recovery.text
        assert len(take(registry, node)) == 1
        context = recovery.json()["collaborationRounds"][-1]["handoffContext"]
        assert context["sourceRunId"] == first["runId"]
        assert context["sourceEventCount"] == len(before["events"])
        assert context["sourceEventId"] == before["events"][-1]["id"]
        assert context["receipt"]["source"]["sessionEventId"] == context["sourceEventId"]
