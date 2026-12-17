import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest
from cryptography.fernet import Fernet

import test_project_manager_api as manager
from relay.api.chat import project_bots as feishu
from relay.chat import feishu as provider
from relay.chat.formatting import assistant_message
from relay.chat.provider_health import probe_chat_integration

setup_env = manager.setup_env


@pytest.fixture(autouse=True)
def channels(monkeypatch):
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_SECRET_KEY", Fernet.generate_key().decode())


@pytest.mark.parametrize("numbered", [False, True])
def test_feishu_project_conversation(setup_env, monkeypatch, numbered):
    app, client, node, project, *_ = setup_env
    manager._ready(app, node)
    store = app.state.context.chat_store
    connection = store.create_integration(
        {
            "provider": "feishu",
            "config": {"appId": "cli_test"},
            "secrets": {"verificationToken": "verify", "appSecret": "test"},
        }
    )["id"]
    url = f"/api/v1/feishu/events/{connection}"
    options = f"/api/v1/feishu/projects/{project['id']}"
    bot_url = f"/api/v1/projects/{project['id']}/manager"
    body = {
        "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
        "expectedVersion": project["version"],
        "feishuIntegrationId": connection,
    }
    assert client.put(bot_url, json=body).status_code == 409
    challenge = {"type": "url_verification", "token": "verify", "challenge": "proof"}
    assert client.post(url, json=challenge).json() == {"challenge": "proof"}
    assert client.post(url, json={**challenge, "token": "wrong"}).status_code == 401
    replies, threads = [], []

    waiting = []

    async def finish(_):
        if waiting:
            command = waiting.pop()
            prompt = replies.pop()
            assert "@Nova" in prompt and "Which day?" in prompt and "Tomorrow" in prompt
            action = next(line for line in prompt.splitlines() if line.startswith("/answer "))
            pick = next(line for line in prompt.splitlines() if line.startswith("/pick "))
            assert "1) Tomorrow — Morning" in prompt
            for invalid in (action, action.replace("/answer", "/allow"), action + "\nTomorrow\nExtra", pick + "\n3"):
                bad = {**message, "message_id": "om_invalid", "content": json.dumps({"text": invalid})}
                callback = {**event, "event": {**event["event"], "message": bad}}
                assert client.post(url, json=callback).status_code == 200
                assert action in replies.pop()
                assert app.state.session_store.pending_permissions(threads[-1])
            for index, expected in enumerate(("Answer sent.", "No matching open permission")):
                answer = {**message, "message_id": f"om_answer_{index}",
                          "content": json.dumps({"text": pick + "\n2,1" if numbered else action + "\nTomorrow"})}
                callback = {**event, "event": {**event["event"], "message": answer}}
                assert client.post(url, json=callback).status_code == 200
                assert replies.pop().startswith(expected)
            poll = client.get(
                f"/api/v1/daemon-nodes/{node['id']}/permission-requests/perm_01234567",
                params={"sessionId": threads[-1]},
                headers={"Authorization": f"Bearer token_{node['id']}"},
            )
            assert poll.json() == {"status": "allow", "answers": {"day": ["Friday", "Tomorrow"] if numbered else ["Tomorrow"]}}
        else:
            command = manager._take_command(app, node)
            threads.append(command["sessionId"])
            if message["message_id"] == "om_4":
                waiting.append(command)
                response = client.post(
                    f"/api/v1/daemon-nodes/{node['id']}/events",
                    headers={"Authorization": f"Bearer token_{node['id']}"},
                    json={
                        "type": "run.permission_requested",
                        "commandId": command["id"],
                        **{k: command[k] for k in ("leaseId", "sessionId", "runId", "agent")},
                        "request": {
                            "id": "perm_01234567", "toolName": "AskUserQuestion", "input": "",
                            "questions": [{"id": "day", "text": "Which day?", "multiSelect": True,
                                           "options": [{"label": "Tomorrow", "description": "Morning"},
                                                       {"label": "Friday"}]}],
                        },
                    },
                )
                assert response.status_code == 200, response.text
                return
        log = '[Codex Exit 0]\nstderr:\nprivate diagnostic\nstdout:\n' + json.dumps({
            "type": "item.completed", "item": {"type": "agent_message", "text": "Tomorrow"},
        })
        manager._complete(app, node, command, threads[-1], agent_log=log)

    async def reply(settings, message_id, text):
        replies.append(text if isinstance(text, str) else text.text)

    monkeypatch.setattr(provider, "reply", reply)
    monkeypatch.setattr(feishu, "asyncio", SimpleNamespace(sleep=finish))
    event = {
        "header": {
            "token": "verify",
            "app_id": "cli_test",
            "event_type": "im.message.receive_v1",
            "tenant_key": "tenant",
        },
        "event": {
            "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_me"}},
            "message": {
                "chat_type": "p2p",
                "message_type": "text",
                "chat_id": "oc_dm",
                "message_id": "om_1",
                "content": json.dumps({"text": "When?"}),
            },
        },
    }
    message = event["event"]["message"]
    message["content"] = json.dumps({"text": "/id"})
    assert client.post(url, json=event).status_code == 200
    assert replies.pop() == "open_id = ou_me\nchat_id = oc_dm"
    message.update(message_id="om_link", content=json.dumps({"text": "/link"}))
    assert client.post(url, json=event).status_code == 200
    code = replies.pop()
    endpoint = f"/api/v1/admin/chat-integrations/{connection}/feishu-links"
    headers = {"Authorization": "Bearer admin_token"}
    payload = {"userId": "@alice", "code": code}
    assert client.post(endpoint, json=payload).status_code == 403
    assert client.post(endpoint, headers=headers, json={**payload, "code": "bad"}).status_code == 400
    other_channel = store.create_integration({"provider": "feishu", "config": {"appId": "cli_test"}})
    assert client.post(endpoint.replace(connection, other_channel["id"]), headers=headers, json=payload).status_code == 400
    for _ in range(2):
        linked = client.post(endpoint, headers=headers, json=payload)
        assert linked.status_code == 200, linked.text
        result = linked.json()["integration"]
        assert result["identityLinkCount"] == result["allowedConversationCount"] == 1
        assert result["identityLinks"][0]["userId"] == project["ownerUserId"]
        assert result["allowedConversations"][0]["conversationId"] == "oc_dm"
        assert code not in linked.text
    store.check_integration(connection, provider_health=(True, "OK"))
    store.activate_integration(connection)
    assert client.get(options).json()["selected"] is None
    message["message_id"] = "om_test"
    message["content"] = json.dumps({"text": "When?"})
    assert client.post(url, json=event).status_code == 200
    assert not replies
    saved = client.put(bot_url, json=body).json()["project"]
    assert client.get(options).json()["selected"] == connection
    directory = client.get("/api/v1/projects?view=directory").json()["projects"]
    assert next(row for row in directory if row["id"] == project["id"])["feishuIntegrationId"] == connection
    for field, value in [("chat_type", "group"), ("chat_id", "other")]:
        original = message[field]
        message[field] = value
        assert client.post(url, json=event).status_code == 200
        message[field] = original
    for key, value in [("app_id", "other"), ("event_type", "im.message.message_read_v1")]:
        original = event["header"][key]
        event["header"][key] = value
        assert client.post(url, json=event).status_code == 200
        event["header"][key] = original
    event["event"]["sender"]["sender_id"]["open_id"] = "ou_other"
    assert client.post(url, json=event).status_code == 200
    event["event"]["sender"]["sender_id"]["open_id"] = "ou_me"
    assert not replies
    for index in (1, 2):
        message["message_id"] = f"om_{index}"
        assert client.post(url, json=event).status_code == 200
        assert replies[-1] == "Tomorrow"
    # A provider retry must reuse the existing daemon run.
    assert client.post(url, json=event).status_code == 200
    assert replies.pop() == "Tomorrow"
    assert len(threads) == 2 and threads[0] == threads[1]
    detail = client.get(f"/api/v1/threads/{threads[0]}?view=transcript&window=compact").json()
    assert detail["chatProvider"] == "feishu"
    summaries = client.get("/api/v1/threads", params={
        "view": "summary", "projectId": project["id"], "kind": "chats",
    }).json()["sessions"]
    assert next(row for row in summaries if row["id"] == threads[0])["chatProvider"] == "feishu"
    other = client.post(
        "/api/v1/projects",
        json={
            "name": "Second",
            "daemonNodeId": node["id"],
            "members": [],
        },
    ).json()["project"]
    second = client.put(
        f"/api/v1/projects/{other['id']}/manager",
        json={
            **body,
            "expectedVersion": other["version"],
            "agent": {**body["agent"], "displayName": "Nova"},
        },
    )
    assert second.status_code == 200, second.text
    message["message_id"] = "om_3"
    assert client.post(url, json=event).status_code == 200
    menu = replies.pop()
    assert "@Atlas" in menu and "@Nova" in menu
    assert len(threads) == 2
    message.update(message_id="om_4", content=json.dumps({"text": "@Nova\nWhat next?"}))
    assert client.post(url, json=event).status_code == 200
    assert replies.pop() == "Tomorrow"
    assert len(threads) == 3 and threads[-1] != threads[0]
    assert app.state.context.session_store.get_session_header(threads[-1])["projectId"] == other["id"]
    assert (
        client.put(bot_url, json={**body, "expectedVersion": saved["version"], "feishuIntegrationId": None}).status_code
        == 200
    )
    message.update(message_id="om_5", content=json.dumps({"text": "@Atlas Hello"}))
    assert client.post(url, json=event).status_code == 200
    assert "@Atlas" not in replies.pop()
    assert len(threads) == 3


def test_feishu_probe_and_reply(monkeypatch):
    settings = {
        "provider": "feishu",
        "config": {"appId": "cli_test"},
        "secrets": {"appSecret": "secret", "verificationToken": "verify"},
    }
    sent, ids = [], []

    def handle(request):
        assert request.url.host == "open.feishu.cn"
        body = json.loads(request.content)
        if request.url.path == "/open-apis/auth/v3/tenant_access_token/internal":
            assert body == {"app_id": "cli_test", "app_secret": "secret"}
            return httpx.Response(200, json={"code": 0, "tenant_access_token": "access"})
        assert request.url.path == "/open-apis/im/v1/messages/om_1/reply"
        assert request.headers["Authorization"] == "Bearer access"
        if body["msg_type"] == "post":
            assert json.loads(body["content"])["en_us"]["content"] == [
                [{"tag": "text", "text": "完成", "style": ["bold"]}]
            ]
            sent.append("rich")
            return httpx.Response(200, json={"code": 0})
        assert body["msg_type"] == "text"
        ids.append(body["uuid"])
        sent.append(json.loads(body["content"])["text"])
        return httpx.Response(200, json={"code": 0})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    assert asyncio.run(probe_chat_integration(settings))[0]
    asyncio.run(provider.reply(settings, "om_1", "明天"))
    asyncio.run(provider.reply(settings, "om_1", "Final answer"))
    asyncio.run(provider.reply(settings, "om_1", "Final answer"))
    asyncio.run(provider.reply(settings, "om_1", assistant_message("**完成**")))
    assert sent == ["明天", "Final answer", "Final answer", "rich"]
    assert ids[0] != ids[1] == ids[2]
