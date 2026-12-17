from __future__ import annotations

from tempfile import TemporaryDirectory

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from app_state_helpers import replace_app_context
from relay.app import create_app
from user_ids import user_id


@pytest.fixture(autouse=True)
def _channels_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    """Chat channels ship disabled; these tests cover the enabled feature."""
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    # Chat secrets live encrypted in the database.
    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", Fernet.generate_key().decode())

CHAT_HEADERS = {"Authorization": "Bearer chat_secret"}
CONVERSATION = {
    "provider": "discord",
    "tenantId": "guild_123",
    "externalUserId": "discord_user_1",
    "conversationId": "channel_123",
}


async def _healthy_provider(_settings):
    return True, "Provider credentials verified."


def _bootstrap_admin(client: TestClient) -> None:
    assert client.post("/api/v1/auth/bootstrap", json={
        "token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719",
    }).status_code == 200
    assert client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"}).status_code == 200


def _active_integration(client: TestClient) -> str:
    replace_app_context(client.app, chat_probe=_healthy_provider)
    assert client.post("/api/v1/admin/accounts", json={
        "username": "alice",
        "email": "alice@example.com", "password": "harbor-quartz-8830",
        "userId": "alice",
        "displayName": "Alice",
    }).status_code == 201
    owner = TestClient(client.app)
    assert owner.post("/api/v1/auth/login", json={
        "username": "alice", "password": "harbor-quartz-8830",
    }).status_code == 200
    integration_id = owner.post("/api/v1/chat-integrations", json={
        "provider": "discord",
        "displayName": "Eng Discord",
        "tenantId": "guild_123",
        "secrets": {"botToken": "discord-secret-token"},
    }).json()["integration"]["id"]
    owner.post(f"/api/v1/chat-integrations/{integration_id}/identity-links", json={
        "externalUserId": "discord_user_1", "userId": user_id("alice"), "defaultSandboxId": "sbx_alice",
    })
    owner.post(f"/api/v1/chat-integrations/{integration_id}/allowed-conversations", json={
        "conversationId": "channel_123", "label": "team-agents",
    })
    assert owner.post(f"/api/v1/chat-integrations/{integration_id}/health-checks").status_code == 200
    assert owner.post(f"/api/v1/chat-integrations/{integration_id}/activations").status_code == 200
    return integration_id


def _create_session(client: TestClient, owner: str) -> str:
    response = client.post("/api/v1/threads", json={
        "taskGoal": f"task for {owner}",
        "assignments": [{"agent": "claude"}],
        "ownerUserId": owner,
    })
    assert response.status_code == 201
    return response.json()["id"]


def test_conversation_mapping_round_trip(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        conversation = {**CONVERSATION, "integrationId": _active_integration(client)}
        session_id = _create_session(client, user_id("alice"))

        # No binding yet.
        unbound = client.post("/api/v1/internal/chat/conversation/session", headers=CHAT_HEADERS, json=conversation)
        assert unbound.status_code == 200
        assert unbound.json()["session"] is None

        # Bind the thread to alice's session.
        def reject_history(*_args, **_kwargs):
            pytest.fail("Chat conversation mapping only needs the Thread owner")

        with monkeypatch.context() as scoped:
            scoped.setattr(client.app.state.session_store, "get_session", reject_history)
            bind = client.post(
                "/api/v1/internal/chat/conversation/mapping",
                headers=CHAT_HEADERS,
                json={**conversation, "sessionId": session_id, "messageId": "provider_reply_1"},
            )
        assert bind.status_code == 200
        assert bind.json()["mapping"]["sessionId"] == session_id
        assert bind.json()["mapping"]["ownerUserId"] == user_id("alice")
        assert bind.json()["mapping"]["providerMessageId"] == "provider_reply_1"

        # Resolving now returns the bound session.
        resolved = client.post("/api/v1/internal/chat/conversation/session", headers=CHAT_HEADERS, json=conversation)
        assert resolved.status_code == 200
        assert resolved.json()["session"]["id"] == session_id

        # And it appears in the owner's conversation list.
        listed = client.post("/api/v1/internal/chat/conversation/sessions", headers=CHAT_HEADERS, json=conversation)
        assert listed.status_code == 200
        assert [s["id"] for s in listed.json()["sessions"]] == [session_id]


def test_conversation_mapping_rejects_foreign_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        conversation = {**CONVERSATION, "integrationId": _active_integration(client)}
        bob_session = _create_session(client, user_id("bob"))

        client.app.state.chat_store.set_conversation_session(
            {**conversation, "messageId": "private"}, bob_session, user_id("bob"),
        )
        lookup = client.post("/api/v1/internal/chat/conversation/session", headers=CHAT_HEADERS, json=conversation)
        assert lookup.json() == {"session": None, "mapping": None}

        # alice's thread may not bind to bob's session.
        rejected = client.post("/api/v1/internal/chat/conversation/mapping", headers=CHAT_HEADERS, json={**conversation, "sessionId": bob_session})
        assert rejected.status_code == 403

        alice = _create_session(client, user_id("alice"))
        rebound = client.post("/api/v1/internal/chat/conversation/mapping", headers=CHAT_HEADERS,
                              json={**conversation, "sessionId": alice})
        assert rebound.json()["mapping"]["providerMessageId"] is None


def test_conversation_mapping_rejects_ownerless_legacy_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        conversation = {**CONVERSATION, "integrationId": _active_integration(client)}
        legacy_session = app.state.session_store.create_session({
            "workspacePath": "/workspace",
            "taskGoal": "legacy task",
            "participants": ["human"],
        })["id"]

        rejected = client.post(
            "/api/v1/internal/chat/conversation/mapping",
            headers=CHAT_HEADERS,
            json={**conversation, "sessionId": legacy_session},
        )

        assert rejected.status_code == 403


def test_conversation_mapping_requires_service_token(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        conversation = {**CONVERSATION, "integrationId": _active_integration(client)}

        unauth = client.post("/api/v1/internal/chat/conversation/session", json=conversation)
        assert unauth.status_code == 401


@pytest.mark.parametrize("view", ["chat", "threads"])
def test_thread_list_scopes_records_without_reading_history(monkeypatch, view):
    from relay.persistence.events import relay_event

    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        conversation = {**CONVERSATION, "integrationId": _active_integration(client)}
        visible = _create_session(client, user_id("alice"))
        archived = _create_session(client, user_id("alice"))
        app.state.session_store.append_event(archived, relay_event("session.archived", archived, {}))
        _create_session(client, user_id("bob"))
        original = app.state.session_store.list_session_record_page

        def scoped(**kwargs):
            assert kwargs.get("owner_user_id") == user_id("alice"), "history must be scoped in storage"
            if view == "chat":
                assert kwargs.get("include_archived") is False
            return original(**kwargs)

        monkeypatch.setattr(app.state.session_store, "list_session_record_page", scoped)
        if view == "chat":
            response = client.post("/api/v1/internal/chat/conversation/sessions", headers=CHAT_HEADERS, json=conversation)
        else:
            assert client.post("/api/v1/auth/login", json={"username": "alice", "password": "harbor-quartz-8830"}).status_code == 200
            response = client.get("/api/v1/threads")
        assert response.status_code == 200, response.text
        expected = {visible} if view == "chat" else {visible, archived}
        assert {s["id"] for s in response.json()["sessions"]} == expected
        assert all("events" not in s and s["eventCount"] for s in response.json()["sessions"])


@pytest.mark.parametrize("invalid_owner", [None, "", 123])
def test_invalid_chat_identity_cannot_turn_into_an_unscoped_list(monkeypatch, tmp_path, invalid_owner):
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    app = create_app(tmp_path)
    monkeypatch.setattr(app.state.chat_store, "resolve_identity", lambda payload: {"userId": invalid_owner})
    queries = []
    monkeypatch.setattr(app.state.session_store, "list_session_record_page", lambda **kwargs: queries.append(kwargs) or [])
    response = TestClient(app).post(
        "/api/v1/internal/chat/conversation/sessions", headers=CHAT_HEADERS, json=CONVERSATION,
    )
    assert response.status_code == 404
    assert queries == [], "an invalid identity must never reach an unfiltered storage query"


def test_gateway_mapping_isolated_by_channel_and_sender(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_secret")
    client = TestClient(create_app(tmp_path))
    _bootstrap_admin(client)
    first = _active_integration(client)
    store = client.app.state.chat_store
    other = store.create_integration({"provider": "discord", "secrets": {"botToken": "test"}}, owner_user_id=user_id("alice"))["id"]
    for sender in ("discord_user_1", "second"):
        store.add_identity_link(other, {"externalUserId": sender, "userId": user_id("alice")})
    store.add_allowed_conversation(other, CONVERSATION)
    store.check_integration(other, provider_health=(True, "ok"))
    store.activate_integration(other)
    session = _create_session(client, user_id("alice"))
    path = "/api/v1/internal/chat/conversation/"
    source = {**CONVERSATION, "integrationId": other}
    result = client.post(path + "mapping", headers=CHAT_HEADERS, json={**source, "sessionId": session})
    assert result.status_code == 200
    for change in ({"integrationId": first}, {"externalUserId": "second"}):
        lookup = client.post(path + "session", headers=CHAT_HEADERS, json={**source, **change})
        assert lookup.json() == {"session": None, "mapping": None}
    assert client.post(path + "session", headers=CHAT_HEADERS, json=source).json()["session"]["id"] == session
