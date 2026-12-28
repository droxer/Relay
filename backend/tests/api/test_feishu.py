import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import httpx
import pytest
from cryptography.fernet import Fernet

import test_project_manager_api as manager
from relay.api.chat import project_bots as feishu
from relay.chat import feishu as provider
from relay.chat.formatting import assistant_message
from relay.chat.provider_health import probe_chat_integration
from relay.persistence.project.store import ProjectVersionConflict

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
        },
        owner_user_id=project["ownerUserId"],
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
    endpoint = f"/api/v1/chat-integrations/{connection}/feishu-links"
    payload = {"code": code}
    assert client.post(endpoint, json={**payload, "userId": "other"}).status_code == 403
    assert client.post(endpoint, json={**payload, "code": "bad"}).status_code == 400
    other_channel = store.create_integration({"provider": "feishu", "config": {"appId": "cli_test"}}, owner_user_id=project["ownerUserId"])
    assert client.post(endpoint.replace(connection, other_channel["id"]), json=payload).status_code == 400
    for _ in range(2):
        linked = client.post(endpoint, json=payload)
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
    assert client.put(bot_url, json=body).status_code == 200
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
    other_options = client.get(f"/api/v1/feishu/projects/{other['id']}").json()
    assert other_options["selected"] is None
    assert other_options["connections"][0]["id"] == connection
    assert other_options["connections"][0]["boundProject"] == {
        "id": project["id"], "name": project["name"], "botName": "Atlas",
    }
    conflict = client.put(
        f"/api/v1/projects/{other['id']}/manager",
        json={
            **body,
            "expectedVersion": other["version"],
            "agent": {**body["agent"], "displayName": "Nova"},
        },
    )
    assert conflict.status_code == 409
    assert conflict.json()["detail"] == "feishu_connection_already_bound"
    # A project without a Project Bot cannot be bound from the channel side.
    bind_url = f"/api/v1/chat-integrations/{connection}/project-bot"
    assert client.put(bind_url, json={"projectId": other["id"]}).status_code == 409
    second = client.put(
        f"/api/v1/projects/{other['id']}/manager",
        json={
            "expectedVersion": other["version"],
            "agent": {**body["agent"], "displayName": "Nova"},
        },
    )
    assert second.status_code == 200, second.text
    # Binding from the channel side transfers the channel exclusively to `other`.
    rebound = client.put(bind_url, json={"projectId": other["id"]})
    assert rebound.status_code == 200, rebound.text
    assert rebound.json()["boundProject"] == {"id": other["id"], "name": "Second", "botName": "Nova"}
    assert client.get(options).json()["selected"] is None
    assert client.get(f"/api/v1/feishu/projects/{other['id']}").json()["selected"] == connection
    message.update(message_id="om_4", content=json.dumps({"text": "@Nova\nWhat next?"}))
    assert client.post(url, json=event).status_code == 200
    assert replies.pop() == "Tomorrow"
    assert len(threads) == 3 and threads[-1] != threads[0]
    assert app.state.context.session_store.get_session_header(threads[-1])["projectId"] == other["id"]
    unbound = client.put(bind_url, json={"projectId": None})
    assert unbound.status_code == 200, unbound.text
    assert unbound.json()["boundProject"] is None
    replies.clear()
    message.update(message_id="om_5", content=json.dumps({"text": "@Atlas Hello"}))
    assert client.post(url, json=event).status_code == 200
    assert not replies
    assert len(threads) == 3


@pytest.fixture
def bound_channels(setup_env):
    app, client, node, project, *_ = setup_env
    manager._ready(app, node)
    store = app.state.context.chat_store
    owner = project["ownerUserId"]

    def make_active_channel(name: str, app_id: str) -> str:
        channel_id = store.create_integration(
            {
                "provider": "feishu",
                "displayName": name,
                "config": {"appId": app_id},
                "secrets": {"verificationToken": "verify", "appSecret": "test"},
            },
            owner_user_id=owner,
        )["id"]
        store.add_identity_link(channel_id, {"userId": owner, "externalUserId": f"ou_{app_id}"})
        store.add_allowed_conversation(channel_id, {"conversationId": f"oc_{app_id}", "label": "DM"})
        store.check_integration(channel_id, provider_health=(True, "OK"))
        store.activate_integration(channel_id)
        return channel_id

    ch1 = make_active_channel("Feishu Alpha", "cli_alpha")
    ch2 = make_active_channel("Feishu Beta", "cli_beta")
    draft = store.create_integration(
        {"provider": "feishu", "displayName": "Feishu Draft", "config": {"appId": "cli_draft"}},
        owner_user_id=owner,
    )["id"]

    other = client.post(
        "/api/v1/projects",
        json={"name": "Beta Project", "daemonNodeId": node["id"], "members": []},
    ).json()["project"]
    bot_profile = {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"}
    p1 = client.put(
        f"/api/v1/projects/{project['id']}/manager",
        json={"agent": bot_profile, "expectedVersion": project["version"], "feishuIntegrationId": ch1},
    )
    assert p1.status_code == 200, p1.text

    available = client.get(f"/api/v1/feishu/projects/{other['id']}").json()["connections"]
    assert next(item for item in available if item["id"] == ch2)["boundProject"] is None

    # Second project can bind ch2 while ch1 stays bound to project 1.
    p2 = client.put(
        f"/api/v1/projects/{other['id']}/manager",
        json={
            "agent": {**bot_profile, "displayName": "Nova"},
            "expectedVersion": other["version"],
            "feishuIntegrationId": ch2,
        },
    )
    assert p2.status_code == 200, p2.text
    return project, other, ch1, ch2, draft


def test_multiple_channels_same_provider_and_direct_binding(setup_env, bound_channels):
    client = setup_env[1]
    project, other, ch1, ch2, draft = bound_channels
    # Inactive channel cannot bind directly.
    assert client.put(
        f"/api/v1/chat-integrations/{draft}/project-bot",
        json={"projectId": project["id"]},
    ).status_code == 409
    assert client.put(
        f"/api/v1/chat-integrations/{ch1}/project-bot",
        json={"projectId": "nonexistent"},
    ).status_code == 404

    # Second project sees both channels, with ch1 marked as bound to project 1 and ch2 bound to itself.
    choices_resp = client.get(f"/api/v1/feishu/projects/{other['id']}").json()["connections"]
    by_id = {item["id"]: item for item in choices_resp}
    assert set(by_id) == {ch1, ch2}
    assert by_id[ch1]["boundProject"] == {"id": project["id"], "name": project["name"], "botName": "Atlas"}
    assert by_id[ch2]["boundProject"] == {"id": other["id"], "name": "Beta Project", "botName": "Nova"}


def test_transfer_rejects_unconfirmed_destination_replacement(setup_env, bound_channels):
    app, client, *_ = setup_env
    project, other, ch1, ch2, _ = bound_channels
    url = f"/api/v1/chat-integrations/{ch1}/project-bot"
    body = {"projectId": other["id"], "expectedSourceProjectId": project["id"], "expectedDestinationChannelId": None}
    assert client.put(url, json=body).status_code == 409
    store = app.state.context.project_store
    assert store.get_project(project["id"])["feishuIntegrationId"] == ch1
    assert store.get_project(other["id"])["feishuIntegrationId"] == ch2
    assert client.put(url, json={**body, "expectedDestinationChannelId": ch2}).status_code == 200
    assert store.get_project(project["id"])["feishuIntegrationId"] is None
    assert store.get_project(other["id"])["feishuIntegrationId"] == ch1


def test_transfer_rolls_back_on_destination_conflict(setup_env, bound_channels, monkeypatch):
    app, client, *_ = setup_env
    project, other, ch1, ch2, _ = bound_channels
    store = app.state.context.project_store
    update = store.update_project
    before = store.get_project(project["id"])

    def conflict(pid, *args, **kwargs):
        if pid == other["id"]:
            raise ProjectVersionConflict(pid)
        return update(pid, *args, **kwargs)

    monkeypatch.setattr(store, "update_project", conflict)
    result = client.put(f"/api/v1/chat-integrations/{ch1}/project-bot", json={"projectId": other["id"]})
    assert result.status_code == 409
    assert store.get_project(project["id"]) == before
    assert store.get_project(other["id"])["feishuIntegrationId"] == ch2


def test_restore_does_not_reclaim_channel(setup_env, bound_channels):
    app, client, *_ = setup_env
    project, other, ch1, _, _ = bound_channels
    store = app.state.context.project_store
    pid = project["id"]
    for action in ("archive", "unarchive"):
        response = client.post(f"/api/v1/projects/{pid}/{action}", params={"expectedVersion": store.get_project(pid)["version"]})
        assert response.status_code == 200
        if action == "archive":
            assert client.put(f"/api/v1/chat-integrations/{ch1}/project-bot", json={"projectId": other["id"]}).status_code == 200
    assert store.get_project(pid)["feishuIntegrationId"] is None
    assert store.get_project(other["id"])["feishuIntegrationId"] == ch1


def test_only_one_confirmed_binding_wins(setup_env, bound_channels):
    app, client, *_ = setup_env
    project, other, ch1, ch2, _ = bound_channels
    url = f"/api/v1/chat-integrations/{ch1}/project-bot"
    assert client.put(url, json={"projectId": None}).status_code == 200
    barrier = Barrier(2)

    def bind(target):
        barrier.wait(timeout=10)
        return client.put(url, json={
            "projectId": target["id"], "expectedSourceProjectId": None,
            "expectedDestinationChannelId": ch2 if target == other else None,
        }).status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(bind, [project, other])) == [200, 409]
    rows = app.state.context.project_store.list_projects(project["ownerUserId"])
    assert sum(row.get("feishuIntegrationId") == ch1 for row in rows) == 1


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
