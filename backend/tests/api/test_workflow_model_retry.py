"""Owner retries after fixing the Agent's model settings."""

import pytest

from relay.persistence.session.reducer import materialize_events
from test_task_workflows import start_task, take, task_workflow
from test_team_workflows import workflow_world
from test_workflow_progression import decision, finish


def register_models(registry, node, efforts):
    registry.register({
        **node, "sandboxId": node["id"], "token": "token_node_here", "protocolVersion": 1,
        "supportedAgents": ["codex", "claude"],
        "capabilities": [*node["capabilities"], "agent-model", "reasoning-effort"],
        "agentModels": {"codex": list(efforts)}, "codexReasoningEfforts": efforts,
    })


@pytest.mark.parametrize("policy", [
    {"model": "small", "reasoningEffort": "low"},
    {"model": "large", "reasoningEffort": "high"},
    {},
])
def test_retry_after_model_correction(monkeypatch, policy):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        registry = app.state.registry
        register_models(registry, node, {"small": ["low"], "large": ["high"]})
        agent = payload["memberAgentIds"][1]
        payload["workflowSteps"][1].update(requiresApproval=False, agentId=agent)
        path = f"/api/v1/agents/{agent}"
        invalid = {"model": "small", "reasoningEffort": "high"}
        assert client.patch(path, json={"modelPolicy": invalid}).status_code == 200
        task, _ = task_workflow(client, project, payload)
        sid = start_task(client, task)["id"]
        first, = take(registry, node)
        finish(registry, node, first, {"Design": "ready"})
        session = client.get(f"/api/v1/threads/{sid}").json()
        run = session["workflowRuns"][0]
        assert run["status"] == "blocked"
        assert "does not support" in run["admissionError"]
        url = f"/api/v1/threads/{sid}/workflow-decisions"
        body = decision(session, "retry")
        refused = client.post(url, json=body)
        assert refused.status_code == 409
        expected = {"code": "unsupported_reasoning_effort", "message": run["admissionError"]}
        assert refused.json()["detail"] == expected
        assert take(registry, node) == []

        still_invalid = {"model": "small", "reasoningEffort": "medium"}
        assert client.patch(path, json={"modelPolicy": still_invalid}).status_code == 200
        refused = client.post(url, json=body)
        assert refused.status_code == 409
        assert refused.json()["detail"] == expected
        assert app.state.session_store.get_session(sid)["workflowRuns"] == [run]
        assert take(registry, node) == []

        edited = client.patch(path, json={"modelPolicy": policy}).json()["agent"]
        response = client.post(url, json=body)
        assert response.status_code == 200, response.text
        assert client.post(url, json=body).status_code == 409
        retried, = take(registry, node)
        assert retried["logicalAgentId"] == agent
        assert retried["agentVersion"] == edited["version"]
        assert retried["state"].get("reasoning_effort") == policy.get("reasoningEffort")
        assert retried["state"].get("agent_model") == policy.get("model")
        assert "ready" in retried["state"]["assignment_brief"]
        finish(registry, node, retried, {"URL": "shipped"})
        saved = app.state.session_store.get_session(sid)
        assert saved["status"] == "completed"
        assert saved["workflowRuns"][0]["assignments"][0] == run["assignments"][0]
        assert materialize_events(saved["events"])["workflowRuns"] == saved["workflowRuns"]


@pytest.mark.parametrize("change", [{"instructions": "New instructions"}, {"skillPolicy": {"changed": True}}])
def test_retry_keeps_version_fence_for_other_profile_changes(monkeypatch, change):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        task, _ = task_workflow(client, project, payload)
        sid = start_task(client, task)["id"]
        first, = take(app.state.registry, node)
        finish(app.state.registry, node, first, {})
        session = app.state.session_store.get_session(sid)
        app.state.agent_store.update_agent(payload["leadAgentId"], {**change, "modelPolicy": {"model": "large"}})
        url = f"/api/v1/threads/{sid}/workflow-decisions"
        body = decision(session, "retry")
        assert client.post(url, json={**body, "retryProfile": {"version": 2}}).status_code == 400
        response = client.post(url, json=body)
        assert response.status_code == 409
        assert response.json()["detail"] == "logical agent version changed"
        assert app.state.session_store.get_session(sid) == session
        assert take(app.state.registry, node) == []


def test_retry_after_catalog_change_on_second_loop_keeps_review_feedback(monkeypatch):
    from test_workflow_loops import loop_definition

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        registry = app.state.registry
        register_models(registry, node, {"small": ["low", "high"]})
        agent = payload["leadAgentId"]
        path = f"/api/v1/agents/{agent}"
        assert client.patch(path, json={"modelPolicy": {"model": "small", "reasoningEffort": "high"}}).status_code == 200
        task, _ = task_workflow(client, project, loop_definition(project, payload))
        sid = start_task(client, task)["id"]
        build, = take(registry, node)
        assert build["state"]["reasoning_effort"] == "high"
        finish(registry, node, build, {"Design": "candidate"})
        review, = take(registry, node)
        register_models(registry, node, {"small": ["low"]})
        finish(registry, node, review, {
            "Review": "Reviewed", "reviewVerdict": "revise", "reviewFeedback": "Fix missing validation",
        })
        blocked = app.state.session_store.get_session(sid)
        run = blocked["workflowRuns"][0]
        assert run["loop"]["iteration"] == 2
        assert "reasoning effort" in run["admissionError"]
        assert client.patch(path, json={"modelPolicy": {"model": "small"}}).status_code == 200
        url = f"/api/v1/threads/{sid}/workflow-decisions"
        response = client.post(url, json=decision(blocked, "retry"))
        assert response.status_code == 200, response.text
        resumed = response.json()["workflowRuns"][0]
        assert resumed["assignments"][0]["workflowAttempt"] == 3
        assert resumed["attemptResults"] == run["attemptResults"]
        assert resumed["loop"] == run["loop"]
        retried, = take(registry, node)
        assert "reasoning_effort" not in retried["state"]
        assert "Fix missing validation" in retried["state"]["assignment_brief"]
        finish(registry, node, retried, {"Design": "corrected"})
        second_review, = take(registry, node)
        finish(registry, node, second_review, {"Review": "Verified", "reviewVerdict": "pass"})
        waiting = app.state.session_store.get_session(sid)
        assert waiting["workflowRuns"][0]["status"] == "awaiting_approval"
        assert take(registry, node) == []
        approved = client.post(url, json=decision(waiting, "approve"))
        assert approved.status_code == 200, approved.text
        deploy, = take(registry, node)
        assert deploy["logicalAgentId"] == agent
        assert "reasoning_effort" not in deploy["state"]
        finish(registry, node, deploy, {"URL": "shipped"})
        saved = app.state.session_store.get_session(sid)
        assert saved["status"] == "completed"
        assert materialize_events(saved["events"])["workflowRuns"] == saved["workflowRuns"]


def test_parallel_retry_preserves_active_sibling_and_updates_pending_review(monkeypatch):
    from test_parallel_workflows import configure
    from test_workflow_progression import start

    with workflow_world(monkeypatch) as (app, client, node, _, _, payload):
        node = configure(app, {**node, "capabilities": [*node["capabilities"], "agent-model"]}, payload)
        registry = app.state.registry
        session = start(client, payload)
        first, second = take(registry, node)
        finish(registry, node, second, {}, roundResult=None)
        blocked = app.state.session_store.get_session(session["id"])
        agent = second["logicalAgentId"]
        edited = client.patch(f"/api/v1/agents/{agent}", json={"modelPolicy": {"model": "small"}}).json()["agent"]
        url = f"/api/v1/threads/{session['id']}/workflow-decisions"
        response = client.post(url, json=decision(blocked, "retry"))
        assert response.status_code == 200, response.text
        steps = response.json()["workflowRuns"][0]["assignments"]
        assert steps[0]["assignmentId"] == first["assignmentId"]
        assert steps[1]["agentVersion"] == edited["version"]
        assert steps[1]["agentModel"] == "small"
        assert steps[3]["agentVersion"] == edited["version"]
        assert steps[3]["agentModel"] == "small"
        retried, = take(registry, node)
        assert retried["logicalAgentId"] == agent
        assert retried["state"]["agent_model"] == "small"
        saved = app.state.session_store.get_session(session["id"])
        assert materialize_events(saved["events"])["workflowRuns"] == saved["workflowRuns"]


@pytest.mark.parametrize("change", ["model", "unsupported", "instructions"])
def test_rework_admits_the_developer_or_blocks_on_that_step(monkeypatch, change):
    from test_workflow_loops import loop_definition

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        registry = app.state.registry
        register_models(registry, node, {"small": ["low"], "large": ["high"]})
        agent = payload["leadAgentId"]
        path = f"/api/v1/agents/{agent}"
        small = {"model": "small", "reasoningEffort": "low"}
        assert client.patch(path, json={"modelPolicy": small}).status_code == 200
        task, _ = task_workflow(client, project, loop_definition(project, payload))
        sid = start_task(client, task)["id"]
        for _ in range(2):
            build, = take(registry, node)
            finish(registry, node, build, {"Design": "candidate"})
            review, = take(registry, node)
            finish(registry, node, review, {
                "Review": "Checked", "reviewVerdict": "revise", "reviewFeedback": "Keep the selection",
            })
        session = app.state.session_store.get_session(sid)
        url = f"/api/v1/threads/{sid}/workflow-decisions"
        body = {**decision(session, "rework"), "redoStepId": "design"}
        large = {"model": "large", "reasoningEffort": "high"}
        edit = {"modelPolicy": large}
        if change == "unsupported":
            edit = {"modelPolicy": {"model": "small", "reasoningEffort": "high"}}
        elif change == "instructions":
            edit["instructions"] = "Changed instructions"
        edited = client.patch(path, json=edit).json()["agent"]
        assert client.post(url, json={**body, "retryProfile": edited}).status_code == 400
        response = client.post(url, json=body)
        assert response.status_code == 200, response.text
        assert client.post(url, json=body).status_code == 409
        saved = app.state.session_store.get_session(sid)
        run = saved["workflowRuns"][0]
        assert run["currentIndex"] == 0 and run["loop"]["iteration"] == 3
        assert run["attemptResults"] == session["workflowRuns"][0]["attemptResults"]
        assert materialize_events(saved["events"])["workflowRuns"] == [run]
        if change != "model":
            assert run["status"] == "blocked"
            assert app.state.task_store.get_task(task["id"])["status"] == "blocked"
            assert take(registry, node) == []
            retry = decision(saved, "retry")
            if change == "instructions":
                assert run["admissionError"] == "logical agent version changed"
                assert client.post(url, json=retry).status_code == 409
                assert take(registry, node) == []
                return
            assert "does not support" in run["admissionError"]
            edited = client.patch(path, json={"modelPolicy": large}).json()["agent"]
            assert client.post(url, json=retry).status_code == 200
        developer, = take(registry, node)
        assert developer["logicalAgentId"] == agent
        assert developer["agentVersion"] == edited["version"]
        assert developer["state"]["agent_model"] == "large"
        assert "Keep the selection" in developer["state"]["assignment_brief"]
