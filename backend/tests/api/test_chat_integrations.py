from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from app_state_helpers import replace_app_context
from relay.app import create_app
from relay.persistence.chat.store import DatabaseChatIntegrationStore
from relay.persistence.chat.integrations import write_integration
from relay.persistence.chat.secrets import write_secret
from relay.persistence.tables.chat import integration_secrets
from store_fixtures import make_chat_store
from relay.chat.provider_health import (
    probe_chat_integration,
    provision_chat_integration,
)
from relay.core.computer_identity import computer_id
from user_ids import user_id

ALICE = user_id("alice")


_CHAT_SECRET_KEY = Fernet.generate_key().decode()


@pytest.fixture(autouse=True)
def _channels_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    """Chat channels ship disabled; these tests cover the enabled feature."""
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    # Chat secrets live encrypted in the database.
    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", _CHAT_SECRET_KEY)


async def _healthy_provider(_settings):
    return True, "Provider credentials verified."


async def _healthy_provision(_settings, _integration_id):
    return True, "Provider callback registered."


def test_provider_probe_uses_telegram_get_me() -> None:
    transport = httpx.MockTransport(
        lambda request: httpx.Response(200, json={"ok": True}, request=request)
    )

    async def run_probe():
        async with httpx.AsyncClient(transport=transport) as client:
            return await probe_chat_integration(
                {
                    "provider": "telegram",
                    "secrets": {"botToken": "token", "webhookSecret": "webhook"},
                },
                client,
            )

    assert asyncio.run(run_probe()) == (True, "Provider credentials verified.")


def test_provider_provision_uses_ui_callback_url() -> None:
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/setWebhook"):
            captured.update(json.loads(request.content))
            return httpx.Response(200, json={"ok": True}, request=request)
        return httpx.Response(
            200,
            json={
                "ok": True,
                "result": {"url": "https://relay.example/api/v1/telegram/events/chat_123"},
            },
            request=request,
        )

    async def run_provision():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await provision_chat_integration(
                {
                    "provider": "telegram",
                    "config": {"publicBaseUrl": "https://relay.example"},
                    "secrets": {"botToken": "token", "webhookSecret": "hook"},
                },
                "chat_123",
                client=client,
            )

    assert asyncio.run(run_provision()) == (True, "Telegram webhook registered.")
    assert captured["url"] == "https://relay.example/api/v1/telegram/events/chat_123"


def test_telegram_provision_rejects_unconfirmed_webhook_url() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payload = (
            {"ok": True}
            if request.url.path.endswith("/setWebhook")
            else {
                "ok": True,
                "result": {"url": "https://wrong.example/webhook"},
            }
        )
        return httpx.Response(200, json=payload, request=request)

    async def run_provision():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await provision_chat_integration(
                {
                    "provider": "telegram",
                    "config": {"publicBaseUrl": "https://relay.example"},
                    "secrets": {"botToken": "token", "webhookSecret": "hook"},
                },
                "chat_123",
                client=client,
            )

    assert asyncio.run(run_provision()) == (
        False,
        "Telegram did not confirm the configured webhook URL.",
    )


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


def _login(client: TestClient, username: str, password: str) -> None:
    response = client.post(
        "/api/v1/auth/login",
        json={
            "username": username,
            "password": password,
        },
    )
    assert response.status_code == 200


def test_chat_integration_setup_flow_redacts_secrets(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        replace_app_context(client.app, chat_probe=_healthy_provider)
        replace_app_context(client.app, chat_provision=_healthy_provision)
        _bootstrap_admin(client)
        _login(client, "admin", "kestrel-vault-7719")
        assert (
            client.post(
                "/api/v1/admin/accounts",
                json={
                    "username": "alice",
                    "email": "alice@example.com", "password": "harbor-quartz-8830",
                    "userId": "alice",
                    "displayName": "Alice",
                },
            ).status_code
            == 201
        )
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
        agent = client.post(
            "/api/v1/admin/agents",
            json={
                "supervisorUserId": ALICE,
                "displayName": "Chat agent",
                "executorKind": "codex",
                "defaultRole": "implementer",
                "computerId": computer_id(node),
            },
        ).json()["agent"]

        _login(client, "alice", "harbor-quartz-8830")
        create = client.post(
            "/api/v1/chat-integrations",
            json={
                "provider": "discord",
                "displayName": "Engineering Discord",
                "tenantId": "guild_123",
                "config": {"commandName": "relay"},
                "secrets": {"botToken": "discord-secret-token"},
            },
        )
        assert create.status_code == 201
        integration = create.json()["integration"]
        integration_id = integration["id"]
        assert integration["provider"] == "discord"
        assert integration["status"] == "draft"
        assert integration["secretConfigured"] is True
        assert integration["secretKeys"] == ["botToken"]
        assert "discord-secret-token" not in create.text

        check = client.post(
            f"/api/v1/chat-integrations/{integration_id}/health-checks"
        )
        assert check.status_code == 200
        assert check.json()["integration"]["status"] == "degraded"

        activate = client.post(
            f"/api/v1/chat-integrations/{integration_id}/activations"
        )
        assert activate.status_code == 400
        assert "identity link" in activate.json()["detail"]

        link = client.post(
            f"/api/v1/chat-integrations/{integration_id}/identity-links",
            json={
                "externalUserId": "discord_user_1",
                "userId": ALICE,
                "displayName": "Alice",
                "defaultAgentId": agent["id"],
            },
        )
        assert link.status_code == 201
        assert link.json()["integration"]["identityLinkCount"] == 1

        conversation = client.post(
            f"/api/v1/chat-integrations/{integration_id}/allowed-conversations",
            json={
                "conversationId": "channel_123",
                "label": "team-agents",
            },
        )
        assert conversation.status_code == 201
        assert conversation.json()["integration"]["allowedConversationCount"] == 1

        check = client.post(
            f"/api/v1/chat-integrations/{integration_id}/health-checks"
        )
        assert check.status_code == 200
        assert check.json()["integration"]["health"]["ok"] is True

        activate = client.post(
            f"/api/v1/chat-integrations/{integration_id}/activations"
        )
        assert activate.status_code == 200
        assert activate.json()["integration"]["status"] == "active"
        assert activate.json()["provisioning"]["ok"] is True
        assert "discord-secret-token" not in activate.text

        runtime = client.get(
            "/api/v1/internal/chat/integrations/runtime",
            headers={"Authorization": "Bearer chat_secret"},
        )
        assert runtime.status_code == 200
        assert (
            runtime.json()["integrations"][0]["secrets"]["botToken"]
            == "discord-secret-token"
        )

        resolved = client.post(
            "/api/v1/internal/chat/identity/resolve",
            headers={"Authorization": "Bearer chat_secret"},
            json={
                "provider": "discord",
                "tenantId": "guild_123",
                "integrationId": integration_id,
                "externalUserId": "discord_user_1",
                "conversationId": "channel_123",
            },
        )
        assert resolved.status_code == 200
        assert resolved.json()["identity"]["userId"] == ALICE
        assert resolved.json()["identity"]["defaultAgentId"] == agent["id"]

        disallowed = client.post(
            "/api/v1/internal/chat/identity/resolve",
            headers={"Authorization": "Bearer chat_secret"},
            json={
                "provider": "discord",
                "tenantId": "guild_123",
                "integrationId": integration_id,
                "externalUserId": "discord_user_1",
                "conversationId": "channel_elsewhere",
            },
        )
        assert disallowed.status_code == 404

        listing = client.get("/api/v1/chat-integrations")
        assert listing.status_code == 200
        assert listing.json()["integrations"][0]["id"] == integration_id
        assert "discord-secret-token" not in listing.text

        audit = client.get(f"/api/v1/chat-integrations/{integration_id}/audit")
        assert audit.status_code == 200
        assert [event["type"] for event in audit.json()["events"]][
            -1
        ] == "chat.integration.activated"


def test_chat_integration_check_rejects_invalid_provider_credentials(
    monkeypatch,
) -> None:
    async def invalid_provider(_settings):
        return False, "Provider rejected the configured credentials."

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        replace_app_context(client.app, chat_probe=invalid_provider)
        _bootstrap_admin(client)
        _login(client, "admin", "kestrel-vault-7719")
        assert (
            client.post(
                "/api/v1/admin/accounts",
                json={
                    "username": "alice",
                    "email": "alice@example.com", "password": "harbor-quartz-8830",
                    "userId": "alice",
                },
            ).status_code
            == 201
        )
        _login(client, "alice", "harbor-quartz-8830")
        integration_id = client.post(
            "/api/v1/chat-integrations",
            json={
                "provider": "telegram",
                "displayName": "Operations Telegram",
                "secrets": {"botToken": "invalid"},
            },
        ).json()["integration"]["id"]
        client.post(
            f"/api/v1/chat-integrations/{integration_id}/identity-links",
            json={
                "externalUserId": "42",
                "userId": ALICE,
            },
        )
        client.post(
            f"/api/v1/chat-integrations/{integration_id}/allowed-conversations",
            json={
                "conversationId": "-100",
            },
        )

        check = client.post(
            f"/api/v1/chat-integrations/{integration_id}/health-checks"
        )
        activate = client.post(
            f"/api/v1/chat-integrations/{integration_id}/activations"
        )

        assert check.status_code == 200
        assert check.json()["integration"]["health"] == {
            "ok": False,
            "message": "Provider rejected the configured credentials.",
            "lastCheckedAt": check.json()["integration"]["health"]["lastCheckedAt"],
        }
        assert activate.status_code == 400


def test_chat_integration_activation_requires_ui_callback_url(monkeypatch) -> None:
    provisioned_secrets = []

    async def capture_provision(settings, _integration_id):
        provisioned_secrets.append(settings["secrets"]["webhookSecret"])
        return True, "Telegram webhook registered."

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        replace_app_context(client.app, chat_probe=_healthy_provider)
        replace_app_context(client.app, chat_provision=capture_provision)
        _bootstrap_admin(client)
        _login(client, "admin", "kestrel-vault-7719")
        assert (
            client.post(
                "/api/v1/admin/accounts",
                json={
                    "username": "alice",
                    "email": "alice@example.com", "password": "harbor-quartz-8830",
                    "userId": "alice",
                },
            ).status_code
            == 201
        )
        _login(client, "alice", "harbor-quartz-8830")
        created = client.post(
            "/api/v1/chat-integrations",
            json={
                "provider": "telegram",
                "displayName": "Operations Telegram",
                "secrets": {
                    "botToken": "token",
                    "webhookSecret": "caller-must-not-control-this",
                },
            },
        ).json()["integration"]
        integration_id = created["id"]
        assert created["secretKeys"] == ["botToken", "webhookSecret"]
        generated_secret = client.app.state.chat_store.connection_settings(
            integration_id
        )["secrets"]["webhookSecret"]
        assert generated_secret != "caller-must-not-control-this"
        bypass = client.patch(f"/api/v1/chat-integrations/{integration_id}", json={"status": "active"})
        assert bypass.status_code == 400
        forbidden_patch = client.patch(
            f"/api/v1/chat-integrations/{integration_id}",
            json={
                "secrets": {"webhookSecret": "bypass-rotation"},
            },
        )
        assert forbidden_patch.status_code == 400

        chat_store = client.app.state.chat_store
        write_secret(chat_store.engine, chat_store._secret_cipher, integration_id, {"botToken": "token"})
        client.patch(
            f"/api/v1/chat-integrations/{integration_id}",
            json={
                "config": {"publicBaseUrl": "https://relay.example"},
            },
        )
        repaired = client.post(
            f"/api/v1/chat-integrations/{integration_id}/webhook-secret-rotations"
        )
        assert repaired.status_code == 200
        client.patch(
            f"/api/v1/chat-integrations/{integration_id}", json={"config": {}}
        )
        client.post(
            f"/api/v1/chat-integrations/{integration_id}/identity-links",
            json={
                "externalUserId": "42",
                "userId": ALICE,
            },
        )
        client.post(
            f"/api/v1/chat-integrations/{integration_id}/allowed-conversations",
            json={
                "conversationId": "-100",
            },
        )
        client.post(f"/api/v1/chat-integrations/{integration_id}/health-checks")

        activate = client.post(
            f"/api/v1/chat-integrations/{integration_id}/activations"
        )

        assert activate.status_code == 400
        assert "public callback URL" in activate.json()["detail"]

        malformed = client.patch(
            f"/api/v1/chat-integrations/{integration_id}",
            json={
                "config": {"publicBaseUrl": "https://relay.example/base?wrong=path"},
            },
        )
        assert malformed.status_code == 200
        client.post(f"/api/v1/chat-integrations/{integration_id}/health-checks")
        assert (
            client.post(
                f"/api/v1/chat-integrations/{integration_id}/activations"
            ).status_code
            == 400
        )

        updated = client.patch(
            f"/api/v1/chat-integrations/{integration_id}",
            json={
                "config": {"publicBaseUrl": "https://relay.example"},
            },
        )
        assert updated.status_code == 200
        client.post(f"/api/v1/chat-integrations/{integration_id}/health-checks")
        activate = client.post(
            f"/api/v1/chat-integrations/{integration_id}/activations"
        )
        assert activate.status_code == 200
        rotated = client.post(
            f"/api/v1/chat-integrations/{integration_id}/webhook-secret-rotations"
        )
        assert rotated.status_code == 200
        assert (
            rotated.json()["provisioning"]["message"] == "Telegram webhook registered."
        )
        assert len(provisioned_secrets) == 3
        assert provisioned_secrets[0] == provisioned_secrets[1]
        assert provisioned_secrets[2] != provisioned_secrets[1]

        previous_secret = client.app.state.chat_store.connection_settings(
            integration_id
        )["secrets"]["webhookSecret"]

        async def reject_then_restore(settings, _integration_id):
            if settings["secrets"]["webhookSecret"] == previous_secret:
                return True, "Previous Telegram webhook restored."
            return False, "Telegram webhook confirmation failed."

        replace_app_context(client.app, chat_provision=reject_then_restore)
        failed_rotation = client.post(
            f"/api/v1/chat-integrations/{integration_id}/webhook-secret-rotations"
        )
        assert failed_rotation.status_code == 400
        assert (
            client.app.state.chat_store.connection_settings(integration_id)["secrets"][
                "webhookSecret"
            ]
            == previous_secret
        )


def test_chat_integrations_require_personal_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "gateway")
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        admin_client = TestClient(app)
        _bootstrap_admin(admin_client)
        _login(admin_client, "admin", "kestrel-vault-7719")

        response = admin_client.post(
            "/api/v1/admin/accounts",
            json={
                "username": "alice",
                "email": "alice@example.com", "password": "userpass",
                "role": "user",
            },
        )
        assert response.status_code == 201

        account_client = TestClient(app)
        _login(account_client, "alice", "userpass")
        mixed = admin_client.get("/api/v1/chat-integrations", headers={
            "Authorization": "Bearer gateway", "X-Relay-User-Id": ALICE,
        })
        assert mixed.status_code == 403
        response = account_client.get("/api/v1/chat-integrations")
        assert response.status_code == 200


def test_chat_integration_store_preserves_concurrent_creates() -> None:
    with TemporaryDirectory() as root:
        store = make_chat_store(root)

        def create(index: int) -> str:
            integration = store.create_integration(
                {
                    "provider": "discord",
                    "displayName": f"Discord {index}",
                    "secrets": {"botToken": f"secret-{index}"},
                },
                owner_user_id="owner",
            )
            return integration["id"]

        with ThreadPoolExecutor(max_workers=8) as pool:
            ids = list(pool.map(create, range(20)))

        integrations = store.list_integrations("owner")
        assert len(integrations) == 20
        assert {item["id"] for item in integrations} == set(ids)
        assert all(item["secretConfigured"] for item in integrations)


def test_database_chat_integration_store_encrypts_secrets(monkeypatch) -> None:
    from cryptography.fernet import Fernet

    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", Fernet.generate_key().decode())
    with TemporaryDirectory() as root:
        store = DatabaseChatIntegrationStore(
            f"sqlite:///{root}/chat.db", create_schema=True
        )
        integration = store.create_integration(
            {
                "provider": "discord",
                "displayName": "Engineering Discord",
                "config": {"publicBaseUrl": "https://relay.example"},
                "secrets": {"botToken": "secret-token"},
            },
            actor="admin",
            owner_user_id="alice",
        )
        store.add_identity_link(
            integration["id"], {"externalUserId": "u1", "userId": "alice"}
        )
        store.add_allowed_conversation(integration["id"], {"conversationId": "c1"})
        store.check_integration(
            integration["id"], provider_health=(True, "Provider credentials verified.")
        )
        activated = store.activate_integration(integration["id"], actor="admin")

        assert activated["status"] == "active"
        assert (
            store.resolve_identity(
                {
                    "provider": "discord",
                    "integrationId": integration["id"],
                    "externalUserId": "u1",
                    "conversationId": "c1",
                }
            )["userId"]
            == "alice"
        )
        assert (
            store.audit_events(integration["id"])[-1]["type"]
            == "chat.integration.activated"
        )
        assert not (Path(root) / "chat").exists()
        with store.engine.begin() as connection:
            encrypted = connection.execute(integration_secrets.select()).mappings().one()["ciphertext"]
        assert "secret-token" not in encrypted

def test_provider_failures_keep_telegram_token_out_of_health_and_activation():
    def fail(request):
        raise httpx.ConnectError(f"Connection failed for {request.url}", request=request)

    async def exercise():
        settings = {"provider": "telegram", "config": {"publicBaseUrl": "https://gateway.example"},
                    "secrets": {"botToken": "private-value", "webhookSecret": "hook"}}
        async with httpx.AsyncClient(transport=httpx.MockTransport(fail)) as client:
            for ok, message in (await probe_chat_integration(settings, client),
                                await provision_chat_integration(settings, "chat", client)):
                assert not ok
                assert "private-value" not in message

    asyncio.run(exercise())


def test_personal_channels_isolate_users_and_legacy_admin(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    admin, alice, bob = (TestClient(app) for _ in range(3))
    _bootstrap_admin(admin)
    _login(admin, "admin", "kestrel-vault-7719")
    base = "/api/v1/chat-integrations"
    legacy = "/api/v1/admin/chat-integrations"
    assert bob.get(base).status_code == 401
    for name, client in (("alice", alice), ("bob", bob)):
        password = "harbor-quartz-8830"
        assert admin.post("/api/v1/admin/accounts", json={
            "username": name, "email": name + "@example.com", "password": password,
            "userId": name, "displayName": name.title(),
        }).status_code == 201
        _login(client, name, password)

    payload = {"provider": "feishu", "displayName": "Same name", "config": {"appId": "cli_test"}}
    assert admin.post(legacy, json=payload).status_code == 404
    created = alice.post(base, json={**payload, "ownerUserId": user_id("bob"), "secrets": {"appSecret": "private"}})
    assert created.status_code == 201
    channel = created.json()["integration"]
    assert channel["ownerUserId"] == ALICE
    assert "private" not in created.text
    path = base + "/" + channel["id"]
    assert alice.patch(path, json={"ownerUserId": user_id("bob")}).json()["integration"]["ownerUserId"] == ALICE
    assert admin.get(legacy).status_code == 404
    assert admin.get(legacy + "/" + channel["id"]).status_code == 404
    for other in (bob, admin):
        assert other.get(base).json()["integrations"] == []
        assert other.post(base, json=payload).status_code == 201
        for method, suffix in (
            ("GET", ""), ("PATCH", ""), ("GET", "/audit"), ("POST", "/health-checks"),
            ("POST", "/activations"), ("POST", "/webhook-secret-rotations"), ("POST", "/telegram-webhooks"),
            ("POST", "/feishu-links"), ("POST", "/telegram-links"), ("POST", "/identity-links"),
            ("DELETE", "/identity-links/id"), ("POST", "/allowed-conversations"),
            ("DELETE", "/allowed-conversations/id"),
        ):
            assert other.request(method, path + suffix, json={"displayName": "changed"}).status_code == 404
    assert alice.get(base).json()["integrations"] == [alice.get(path).json()["integration"]]
    for suffix in ("/identity-links", "/feishu-links", "/telegram-links"):
        assert alice.post(path + suffix, json={"userId": user_id("bob")}).status_code == 403
    store = app.state.context.chat_store
    data = {"provider": "feishu", "integrationId": channel["id"], "externalUserId": "sender", "conversationId": "dm"}
    code = store.channel_link_code(data, store.connection_settings(channel["id"]))
    linked = alice.post(path + "/feishu-links", json={"code": code}).json()["integration"]
    assert linked["identityLinks"][0]["userId"] == ALICE
    assert linked["allowedConversations"][0]["conversationId"] == "dm"


def test_same_sender_is_routed_by_personal_channel(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    store = app.state.context.chat_store
    sender = {"provider": "telegram", "externalUserId": "123", "conversationId": "123"}
    channels = {}
    for owner in (ALICE, user_id("bob")):
        integration = store.create_integration({
            "provider": "telegram", "config": {"publicBaseUrl": "https://relay.example"},
            "secrets": {"botToken": "token-" + owner},
        }, owner_user_id=owner)
        key = integration["id"]
        channels[owner] = key
        assert integration["config"]["delivery"] == "relay"
        code = store.channel_link_code({**sender, "integrationId": key}, store.connection_settings(key))
        store.link_channel_account(key, "telegram", code, owner)
        store.check_integration(key, provider_health=(True, "healthy"))
        store.activate_integration(key)
    assert store.resolve_identity(sender) is None
    assert store.runtime_integrations() == []
    for owner, key in channels.items():
        assert store.resolve_identity({**sender, "integrationId": key})["userId"] == owner
    store.update_integration(channels[ALICE], {"status": "disabled"})
    assert store.resolve_identity({**sender, "integrationId": channels[ALICE]}) is None
    assert store.resolve_identity({**sender, "integrationId": channels[user_id("bob")]})["userId"] == user_id("bob")


def test_ownerless_channels_are_inert(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap_admin(client)
    _login(client, "admin", "kestrel-vault-7719")
    store = app.state.context.chat_store
    for provider in ("discord", "telegram", "feishu"):
        key = "old-" + provider
        write_integration(store.engine, {
            "id": key, "provider": provider, "status": "active", "config": {},
            "identityLinks": [{"externalUserId": "sender", "userId": ALICE}],
            "allowedConversations": [{"conversationId": "room"}],
        }, create=True)
        assert client.get("/api/v1/chat-integrations/" + key).status_code == 404
        assert store.resolve_identity({
            "provider": provider, "integrationId": key, "externalUserId": "sender", "conversationId": "room",
        }) is None
        if provider != "discord":
            assert client.post(f"/api/v1/{provider}/events/{key}", json={}).status_code == 401
        assert store.get_integration(key)["id"] == key
    assert client.get("/api/v1/chat-integrations").json()["integrations"] == []
    assert store.runtime_integrations() == []
