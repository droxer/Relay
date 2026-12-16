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


def test_telegram_project_conversation(setup_env, monkeypatch):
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

    async def transport(self, request, **kwargs):
        assert request.url.host == "api.telegram.org"
        method = request.url.path.split("/")[-1]
        result = True
        if method == "setWebhook":
            registrations.append(json.loads(request.content))
        elif method == "getWebhookInfo":
            result = {"url": registrations[-1]["url"]}
        elif method == "sendMessage":
            replies.append(json.loads(request.content))
        else:
            assert method == "getMe"
        return httpx.Response(200, json={"ok": True, "result": result}, request=request)

    async def finish(_):
        command = manager._take_command(app, node)
        threads.append(command["sessionId"])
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
    for _ in range(2):
        assert client.post(url, json=event, headers=callback).status_code == 200
    assert len(threads) == 1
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
