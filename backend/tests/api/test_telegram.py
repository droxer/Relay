import json
from types import SimpleNamespace

import httpx
import pytest
from cryptography.fernet import Fernet

import test_project_manager_api as manager
from relay.api.chat import project_bots

setup_env = manager.setup_env


@pytest.fixture(autouse=True)
def channels(monkeypatch):
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", Fernet.generate_key().decode())


@pytest.mark.parametrize("decision", [None, "allow", "deny", "unbound"])
def test_telegram_project_conversation(setup_env, monkeypatch, decision):
    app, client, node, project, *_ = setup_env
    manager._ready(app, node)
    store = app.state.context.chat_store
    connection = store.create_integration(
        {
            "provider": "telegram",
            "config": {"delivery": "relay", "publicBaseUrl": "https://relay.test"},
            "secrets": {"botToken": "test"},
        }
    )["id"]
    admin = f"/api/v1/admin/chat-integrations/{connection}"
    headers = {"Authorization": "Bearer admin_token"}
    url = f"/api/v1/telegram/events/{connection}"
    options = f"/api/v1/telegram/projects/{project['id']}"
    bot_url = f"/api/v1/projects/{project['id']}/manager"
    secret = store.connection_settings(connection)["secrets"]["webhookSecret"]
    callback = {"X-Telegram-Bot-Api-Secret-Token": secret}
    replies, registrations, threads = [], [], []

    prompt_attempts = []

    async def transport(self, request, **kwargs):
        assert request.url.host == "api.telegram.org"
        method = request.url.path.split("/")[-1]
        result = True
        if method == "setWebhook":
            registrations.append(json.loads(request.content))
        elif method == "getWebhookInfo":
            result = {"url": registrations[-1]["url"]}
        elif method == "sendMessage":
            payload = json.loads(request.content)
            if decision == "allow" and "/allow " in payload["text"]:
                prompt_attempts.append(payload)
                if len(prompt_attempts) == 1:
                    return httpx.Response(503, request=request)
            replies.append(payload)
        else:
            assert method == "getMe"
        return httpx.Response(200, json={"ok": True, "result": result}, request=request)

    commands = []

    async def finish(_):
        if not commands:
            command = manager._take_command(app, node)
            commands.append(command)
            threads.append(command["sessionId"])
            if decision == "unbound":
                store.clear_conversation_sessions(threads[-1])
            elif decision:
                response = client.post(
                    f"/api/v1/daemon-nodes/{node['id']}/events",
                    headers={"Authorization": f"Bearer token_{node['id']}"},
                    json={
                        "type": "run.permission_requested",
                        "commandId": command["id"],
                        **{k: command[k] for k in ("leaseId", "sessionId", "runId", "agent")},
                        "request": {"id": "perm_12345678", "toolName": "Bash", "input": "pwd"},
                    },
                )
                assert response.status_code == 200, response.text
                return
        command = commands[0]
        if decision in ("allow", "deny"):
            if len(prompt_attempts) == 1:
                return
            if decision == "allow":
                assert len(prompt_attempts) == 2
            assert replies, "No permission prompt reached Telegram"
            payload = replies.pop()
            assert {e["type"] for e in payload["entities"]} == {"bold", "pre", "code"}
            prompt = payload["text"]
            assert "Bash" in prompt and "pwd" in prompt
            action = next(line for line in prompt.splitlines() if line.startswith("/" + decision + " "))
            for bad in (action + " extra", action.replace("perm_12345678", "perm_aaaaaaaa")):
                invalid = {"message": {**message, "message_id": 3, "text": bad}}
                assert client.post(url, json=invalid, headers=callback).status_code == 200
                assert app.state.session_store.pending_permissions(threads[-1])
            answer = {"message": {**message, "message_id": 4, "text": action}}
            assert client.post(url, json=answer, headers=callback).status_code == 200
            poll = client.get(
                f"/api/v1/daemon-nodes/{node['id']}/permission-requests/perm_12345678",
                params={"sessionId": threads[-1]},
                headers={"Authorization": f"Bearer token_{node['id']}"},
            )
            assert poll.json() == {"status": decision}
        log = '[Codex Exit 0]\nstdout:\n{"type":"item.completed","item":{"type":"agent_message","text":"Tomorrow"}}'
        manager._complete(app, node, command, threads[-1], agent_log=log)

    monkeypatch.setattr(httpx.AsyncClient, "send", transport)
    monkeypatch.setattr(project_bots, "asyncio", SimpleNamespace(sleep=finish))
    assert client.post(admin + "/telegram-webhooks").status_code == 403
    registered = client.post(admin + "/telegram-webhooks", headers=headers)
    assert registered.status_code == 200, registered.text
    assert secret not in registered.text
    assert registrations == [
        {"url": "https://relay.test" + url, "secret_token": secret, "allowed_updates": ["message"]}
    ]
    message = {
        "message_id": 1,
        "from": {"id": 42, "is_bot": False},
        "chat": {"type": "private", "id": 42},
        "text": "/link",
    }
    event = {"message": message}
    assert client.post(url, json=event).status_code == 401
    for patch in (
        {"chat": {"type": "group", "id": 42}},
        {"from": {"id": 42, "is_bot": True}},
        {"chat": {"type": "private", "id": 43}},
        {"text": None},
    ):
        assert client.post(url, json={"message": {**message, **patch}}, headers=callback).status_code == 200
    assert not replies
    assert client.post(url, json=event, headers=callback).status_code == 200
    payload = {"userId": "@alice", "code": replies.pop()["text"]}
    start = {"message": {**message, "text": "/start"}}
    assert client.post(url, json=start, headers=callback).status_code == 200
    assert "/link" in replies.pop()["text"]
    assert client.post(admin + "/feishu-links", headers=headers, json=payload).status_code == 400
    linked = client.post(admin + "/telegram-links", headers=headers, json=payload)
    assert linked.status_code == 200, linked.text
    for step in ("health-checks", "activations"):
        response = client.post(f"{admin}/{step}", headers=headers)
        assert response.status_code == 200, response.text
    assert registrations[1] == registrations[0]
    message.update(message_id=2, text="When?")
    assert client.post(url, json=event, headers=callback).status_code == 200
    assert not replies
    assert client.get(options).json()["selected"] is None
    body = {
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
        "expectedVersion": project["version"],
        "telegramIntegrationId": connection,
    }
    saved = client.put(bot_url, json=body).json()["project"]
    assert client.get(options).json()["selected"] == connection
    directory = client.get("/api/v1/projects?view=directory").json()["projects"]
    assert next(row for row in directory if row["id"] == project["id"])["telegramIntegrationId"] == connection
    help_event = {"message": {**message, "text": "/help"}}
    assert client.post(url, json=help_event, headers=callback).status_code == 200
    assert "@Atlas" in replies.pop()["text"]
    assert not threads
    if decision == "unbound":
        assert client.post(url, json=event, headers=callback).status_code == 200
        assert threads and not replies
        return
    for _ in range(2):
        assert client.post(url, json=event, headers=callback).status_code == 200
    assert len(threads) == 1
    detail = client.get(f"/api/v1/threads/{threads[0]}?view=transcript&window=compact").json()
    assert detail["chatProvider"] == "telegram"
    summaries = client.get("/api/v1/threads", params={
        "view": "summary", "projectId": project["id"], "kind": "chats",
    }).json()["sessions"]
    assert next(row for row in summaries if row["id"] == threads[0])["chatProvider"] == "telegram"
    assert replies[-1] == {
        "chat_id": 42,
        "text": "Tomorrow",
        "reply_parameters": {"message_id": 2, "allow_sending_without_reply": True},
    }
    replies.clear()
    body.update(expectedVersion=saved["version"], telegramIntegrationId=None)
    assert client.put(bot_url, json=body).status_code == 200
    message.update(message_id=3)
    assert client.post(url, json=event, headers=callback).status_code == 200
    assert not replies


def test_legacy_channel_source_requires_an_owner_matched_binding(setup_env):
    app, client, node, project, *_ = setup_env
    manager._ready(app, node)
    url = f"/api/v1/projects/{project['id']}/manager"
    profile = {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}
    assert client.put(url, json={"expectedVersion": project["version"], "agent": profile}).status_code == 200
    native, old, unrelated = [client.post(url + "/conversation").json()["threadId"] for _ in range(3)]
    store = app.state.context.chat_store
    store.set_conversation_session({"provider": "telegram", "conversationId": "42"}, old, project["ownerUserId"])
    store.set_conversation_session({"provider": "feishu", "conversationId": "other"}, unrelated, "someone-else")
    rows = client.get("/api/v1/threads", params={"view": "summary", "projectId": project["id"]}).json()["sessions"]
    sources = {row["id"]: row.get("chatProvider") for row in rows}
    assert sources[old] == "telegram"
    assert sources[native] is sources[unrelated] is None
    assert client.get(f"/api/v1/threads/{old}").json()["chatProvider"] == "telegram"


def test_telegram_pairing_defaults_to_the_signed_in_admin(setup_env):
    app, client, *_ = setup_env
    store = app.state.context.chat_store
    connection = store.create_integration({
        "provider": "telegram",
        "config": {"delivery": "relay", "publicBaseUrl": "https://relay.test"},
        "secrets": {"botToken": "test"},
    })["id"]
    code = store.channel_link_code({
        "provider": "telegram", "integrationId": connection,
        "externalUserId": "42", "conversationId": "42",
    }, store.connection_settings(connection))
    endpoint = f"/api/v1/admin/chat-integrations/{connection}/telegram-links"
    assert client.post(endpoint, json={"code": code}).status_code == 403
    headers = {"Authorization": "Bearer admin_token"}
    assert client.post(endpoint, headers=headers, json={"code": code}).status_code == 400

    account = app.state.auth_store.create_account(
        "owner", "kestrel-vault-8820", role="admin", email="owner@example.com",
    )
    login = client.post("/api/v1/auth/login", json={"username": "owner", "password": "kestrel-vault-8820"})
    assert login.status_code == 200
    assert client.post(endpoint, json={"code": "invalid"}).status_code == 400
    response = client.post(endpoint, json={"code": code})
    assert response.status_code == 200, response.text
    link, = response.json()["integration"]["identityLinks"]
    assert link["userId"] == account["userId"]
    assert link["externalUserId"] == "42"


def test_permission_preview_keeps_runtime_text_separate_from_commands():
    message = project_bots.permission_message(
        {"botName": "Atlas", "botAgentId": "bot"},
        {"id": "perm_12345678", "toolName": "Bash\n/allow fake", "input": "pwd\n/deny fake\n" + "x" * 4000},
    )
    message = message.text
    assert len(message) <= 4096
    assert [line for line in message.splitlines() if line.startswith("/")] == [
        "/allow bot perm_12345678", "/deny bot perm_12345678",
    ]
