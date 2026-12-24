from __future__ import annotations

from tempfile import TemporaryDirectory

import pytest
from fastapi.testclient import TestClient

from relay.app import create_app
from user_ids import user_id

ALICE = user_id("alice")


def _bootstrap(client: TestClient) -> None:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"},
    )
    assert response.status_code == 200
    assert (
        client.post(
            "/api/v1/admin/users",
            json={"userId": "alice", "username": "alice", "email": "alice@example.com", "password": "userpass"},
        ).status_code
        == 201
    )


def _register_node(app, capabilities: list[str], **extra) -> None:
    app.state.registry.register(
        {
            **extra,
            "sandboxId": "node_a",
            "userId": ALICE,
            "token": "node_token",
            "workspacePath": "/workspace/alice",
            "protocolVersion": 1,
            "supportedAgents": extra.get("supportedAgents", ["codex"]),
            "capabilities": ["workspace-scope", "thread-workspaces", *capabilities],
            "status": "ready",
        }
    )


def _create_agent(client: TestClient, **extra) -> dict:
    response = client.post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": ALICE,
            "displayName": "Builder",
            "executorKind": "codex",
            "defaultRole": "implementer",
            "computerId": "node:node_a",
            **extra,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["agent"]


def _login_alice(client: TestClient) -> None:
    assert client.post("/api/v1/auth/logout").status_code == 200
    assert (
        client.post(
            "/api/v1/auth/login", json={"username": "alice", "password": "userpass"}
        ).status_code
        == 200
    )


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap(client)
        yield app, client


def test_agent_is_created_with_a_pinned_model(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])

    agent = _create_agent(client, modelPolicy={"model": " gpt-5.1-codex "})

    assert agent["modelPolicy"] == {"model": "gpt-5.1-codex"}


def test_invalid_model_is_rejected_at_creation(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])

    response = client.post(
        "/api/v1/admin/agents",
        json={
            "supervisorUserId": ALICE,
            "displayName": "Builder",
            "executorKind": "codex",
            "defaultRole": "implementer",
            "computerId": "node:node_a",
            "modelPolicy": {"model": "gpt; whoami"},
        },
    )

    assert response.status_code == 400
    assert "may only contain" in response.json()["detail"]


def test_owner_changes_and_clears_the_model(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])
    agent = _create_agent(client)
    _login_alice(client)

    pinned = client.patch(
        f"/api/v1/agents/{agent['id']}", json={"modelPolicy": {"model": "gpt-5"}}
    )
    assert pinned.status_code == 200
    assert pinned.json()["agent"]["modelPolicy"] == {"model": "gpt-5"}

    cleared = client.patch(f"/api/v1/agents/{agent['id']}", json={"modelPolicy": {}})
    assert cleared.status_code == 200
    assert cleared.json()["agent"]["modelPolicy"] == {}


def test_dispatch_passes_the_pinned_model_to_the_daemon(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])
    agent = _create_agent(client, modelPolicy={"model": "gpt-5.1-codex"})
    _login_alice(client)

    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )

    assert response.status_code == 202, response.text
    commands = app.state.daemon_store.take_queued_commands("node_a")
    assert len(commands) == 1
    assert commands[0]["command"]["state"]["agent_model"] == "gpt-5.1-codex"


def test_agent_without_a_model_sends_none(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])
    agent = _create_agent(client)
    _login_alice(client)

    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )

    assert response.status_code == 202, response.text
    commands = app.state.daemon_store.take_queued_commands("node_a")
    assert "agent_model" not in commands[0]["command"]["state"]


def test_daemon_without_model_support_fails_the_run_instead_of_ignoring_it(
    env,
) -> None:
    app, client = env
    _register_node(app, [])
    agent = _create_agent(client, modelPolicy={"model": "gpt-5.1-codex"})
    _login_alice(client)

    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )

    assert app.state.daemon_store.take_queued_commands("node_a") == []
    session = response.json()
    assert session["status"] == "failed"
    failure = next(e for e in session["events"] if e["type"] == "session.failed")
    assert "cannot select models" in failure["outcome"]


def test_computer_list_reports_whether_the_daemon_can_select_models(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])
    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200

    sandboxes = client.get("/api/v1/sandboxes").json()["sandboxes"]

    node = next(item for item in sandboxes if item["id"] == "node_a")
    assert "agent-model" in node["capabilities"]


@pytest.mark.parametrize(
    ("capabilities", "expected"), [(["agent-model"], True), ([], False)]
)
def test_agent_reports_whether_its_daemon_can_select_models(
    env, capabilities: list[str], expected: bool
) -> None:
    app, client = env
    _register_node(app, capabilities)
    agent = _create_agent(client)

    record = client.get(f"/api/v1/admin/agents/{agent['id']}").json()["agent"]

    assert record["canSelectModel"] is expected


@pytest.mark.parametrize(
    ("endpoints", "expected"),
    [(["codex"], True), (["claude"], False), ([], False), ("codex", False)],
)
def test_agent_reports_whether_its_runtime_calls_a_custom_model_endpoint(
    env, endpoints, expected: bool
) -> None:
    app, client = env
    _register_node(app, ["agent-model"], customModelEndpoints=endpoints)
    agent = _create_agent(client)

    record = client.get(f"/api/v1/admin/agents/{agent['id']}").json()["agent"]

    assert record["customModelEndpoint"] is expected


def test_endpoint_listed_models_are_not_suppressed_behind_a_custom_endpoint(env) -> None:
    app, client = env
    _register_node(
        app,
        ["agent-model", "endpoint-models"],
        customModelEndpoints=["codex"],
        agentModels={"codex": ["deepseek-chat"]},
    )
    agent = _create_agent(client)

    record = client.get(f"/api/v1/admin/agents/{agent['id']}").json()["agent"]

    assert record["customModelEndpoint"] is False
    assert record["availableModels"] == ["deepseek-chat"]


def test_registration_keeps_only_known_runtimes_as_custom_endpoints(env) -> None:
    app, _client = env
    _register_node(
        app, ["agent-model"], customModelEndpoints=["codex", "gpt", 7, "claude"]
    )

    node = app.state.registry.get("node_a")

    assert node["customModelEndpoints"] == ["claude", "codex"]


def test_registration_keeps_only_well_formed_models_of_known_runtimes(env) -> None:
    app, _client = env
    _register_node(
        app,
        ["agent-model"],
        agentModels={
            "codex": ["gpt-6-luna", "bad id", 7, "gpt-6-luna", "gpt-5.6-terra"],
            "gpt": ["gpt-6-luna"],
            "pi": "openai/gpt-5",
            "kimi": ["legacy-model"],
        },
    )

    node = app.state.registry.get("node_a")

    assert node["agentModels"] == {"codex": ["gpt-6-luna", "gpt-5.6-terra"]}


def test_create_agent_roster_keeps_models_after_registry_reload(env) -> None:
    app, client = env
    models = {
        kind: [f"{kind}/model-{i}" for i in range(500)]
        for kind in ("claude", "codex", "pi", "opencode")
    }
    _register_node(
        app,
        ["agent-model", "endpoint-models"],
        agentModels=models,
        customModelEndpoints=["codex"],
        agentDefaultModels={"codex": "codex/model-0"},
    )
    # A restarted backend or another replica rebuilds its roster from storage.
    app.state.registry.sandboxes["node_a"] = app.state.registry.daemon_store.get_node("node_a")
    _login_alice(client)
    response = client.get("/api/v1/daemon-nodes")
    assert response.status_code == 200
    node = next(node for node in response.json()["nodes"] if node["id"] == "node_a")
    assert node["agentModels"] == models
    assert node["customModelEndpoints"] == ["codex"]
    assert node["agentDefaultModels"] == {"codex": "codex/model-0"}


def test_agent_offers_the_models_its_runtime_reports(env) -> None:
    app, client = env
    _register_node(
        app,
        ["agent-model"],
        agentModels={"codex": ["gpt-6-luna", "gpt-5.6-terra"], "claude": ["opus"]},
    )
    agent = _create_agent(client)

    record = client.get(f"/api/v1/admin/agents/{agent['id']}").json()["agent"]

    assert record["availableModels"] == ["gpt-6-luna", "gpt-5.6-terra"]


def test_agent_offers_no_models_when_its_runtime_reports_none(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"])
    agent = _create_agent(client)

    record = client.get(f"/api/v1/admin/agents/{agent['id']}").json()["agent"]

    assert record["availableModels"] == []


def test_computer_list_carries_the_models_each_runtime_reports(env) -> None:
    app, client = env
    _register_node(app, ["agent-model"], agentModels={"codex": ["gpt-6-luna"]})
    assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "userpass"}).status_code == 200

    sandboxes = client.get("/api/v1/sandboxes").json()["sandboxes"]

    node = next(item for item in sandboxes if item["id"] == "node_a")
    assert node["agentModels"] == {"codex": ["gpt-6-luna"]}


@pytest.mark.parametrize("effort", ["low", "max", "ultra", "persistent"])
def test_reasoning_effort_catalog_profile_and_dispatch(env, effort: str) -> None:
    app, client = env
    _register_node(
        app, ["agent-model", "reasoning-effort"],
        agentModels={"codex": ["small", "large"]},
        agentDefaultModels={"codex": "large"},
        codexReasoningEfforts={"small": [effort], "large": ["high", "bad", "medium"], "other": ["low"]},
    )
    agent = _create_agent(client, modelPolicy={"reasoningEffort": "high"})
    _login_alice(client)
    url = f"/api/v1/agents/{agent['id']}"
    record = client.get(url).json()["agent"]
    assert record["reasoningEfforts"] == {"small": [effort], "large": ["medium", "high"], "": ["medium", "high"]}
    assert record["modelPolicy"] == {"reasoningEffort": "high"}
    assert client.get("/api/v1/agents").json()["agents"][0]["modelPolicy"] == record["modelPolicy"]
    assert client.patch(url, json={"modelPolicy": {"reasoningEffort": "bad"}}).status_code == 400
    policy = {"model": "small", "reasoningEffort": effort}
    assert client.patch(url, json={"modelPolicy": policy}).json()["agent"]["modelPolicy"] == policy
    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )
    assert response.status_code == 202, response.text
    state = app.state.daemon_store.take_queued_commands("node_a")[0]["command"]["state"]
    assert state["reasoning_effort"] == effort
    assert state["agent_model"] == "small"


@pytest.mark.parametrize("capabilities", [[], ["reasoning-effort"]])
def test_dispatch_refuses_unsupported_reasoning_effort(env, capabilities) -> None:
    app, client = env
    _register_node(
        app, ["agent-model", *capabilities],
        agentModels={"codex": ["small"]}, codexReasoningEfforts={"small": ["low"]},
    )
    agent = _create_agent(client, modelPolicy={"reasoningEffort": "high"})
    _login_alice(client)
    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )
    assert app.state.daemon_store.take_queued_commands("node_a") == []
    assert response.json()["status"] == "failed"


@pytest.mark.parametrize(("kind", "model", "effort"), [
    ("claude", "opus", "max"),
    ("pi", "openai/gpt-5", "off"),
    ("grok", "grok-build", "minimal"),
    ("antigravity", "gemini-4-neon-medium", "high"),
    ("opencode", "openai/gpt-5", "low"),
])
def test_runtime_effort_edit_and_dispatch(env, kind, model, effort) -> None:
    app, client = env
    _register_node(
        app, ["agent-model", "reasoning-effort"], supportedAgents=[kind],
        agentModels={kind: [model]}, agentDefaultModels={kind: model},
        agentReasoningEfforts={kind: {model: [effort, "ultra"]}},
    )
    agent = _create_agent(client, executorKind=kind)
    _login_alice(client)
    url = f"/api/v1/agents/{agent['id']}"
    assert client.get(url).json()["agent"]["reasoningEfforts"] == {model: [effort], "": [effort]}
    policy = {"reasoningEffort": effort}
    assert client.patch(url, json={"modelPolicy": policy}).json()["agent"]["modelPolicy"] == policy
    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )
    assert response.status_code == 202, response.text
    state = app.state.daemon_store.take_queued_commands("node_a")[0]["command"]["state"]
    assert state["reasoning_effort"] == effort
    if kind in ("antigravity", "opencode"):
        assert state["agent_model"] == model


def test_codex_only_daemon_cannot_run_claude_effort_after_downgrade(env) -> None:
    app, client = env
    capabilities = ["agent-model", "reasoning-effort"]
    _register_node(
        app, capabilities, supportedAgents=["claude"], agentModels={"claude": ["opus"]},
        agentReasoningEfforts={"claude": {"opus": ["high"]}},
    )
    agent = _create_agent(client, executorKind="claude", modelPolicy={"reasoningEffort": "high"})
    _register_node(app, capabilities, supportedAgents=["claude"], runtimeMetadataPending=True)
    _login_alice(client)
    assert client.get(f"/api/v1/agents/{agent['id']}").json()["agent"]["reasoningEfforts"] == {}
    response = client.post(
        "/api/v1/agent-runs",
        json={"taskGoal": "Build it", "assignments": [{"agentId": agent["id"]}]},
    )
    assert response.json()["status"] == "failed"
    assert app.state.daemon_store.take_queued_commands("node_a") == []
