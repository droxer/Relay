"""Public connection routes authenticate, scope grants, and keep secrets private."""

import base64
import json
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from cryptography.fernet import Fernet

from relay.connections import mail_oauth, providers
from relay.core.connections import ConnectionConfig, PROVIDERS
from relay.core.ids import new_database_id
from relay.automations.service import automation_service
from relay.automations.connection_events import ConnectionPoller, observe
from relay.core.daemon_capabilities import connection_runtime_error
from relay.persistence.connection.polls import claim_poll
from test_unified_workflows import unified_world, setup_definitions
from datetime import datetime, UTC
from test_github_issue_import import ALICE
from test_github_issue_import import context as context


@pytest.fixture(autouse=True)
def configuration(monkeypatch):
    monkeypatch.setenv("RELAY_CONNECTIONS_ENCRYPTION_KEY", Fernet.generate_key().decode())
    monkeypatch.setenv("RELAY_CONNECTIONS_GITHUB_CLIENT_ID", "client")
    monkeypatch.setenv("RELAY_CONNECTIONS_GITHUB_CLIENT_SECRET", "client-secret")
    monkeypatch.setenv("RELAY_CONNECTIONS_GITHUB_CALLBACK_URL", "https://relay.example/api/v1/connections/callback/github")

    def handler(request):
        if request.url.path.endswith("access_token"):
            return httpx.Response(200, json={"access_token": "secret-token", "scope": "read:user,repo"})
        if request.url.path == "/user":
            return httpx.Response(200, json={"id": 17, "login": "octocat"})
        if request.url.path == "/user/repos":
            return httpx.Response(200, json=[{"id": 42, "full_name": "octo/hello"}])
        if request.url.path == "/repos/octo/hello/issues":
            return httpx.Response(200, json=[{"number": 1, "title": "Connections"}])
        raise AssertionError(str(request.url))

    monkeypatch.setattr(providers, "transport", httpx.MockTransport(handler))


def _connect(client):
    response = client.post("/api/v1/connections/authorizations", json={"provider": "github", "returnTo": "/settings/connections"})
    assert response.status_code == 200, response.text
    state = parse_qs(urlsplit(response.json()["url"]).query)["state"][0]
    callback = client.get("/api/v1/connections/callback/github", params={"state": state, "code": "code"}, follow_redirects=False)
    assert callback.status_code == 303, callback.text
    assert callback.headers["location"] == "/settings/connections"
    return client.get("/api/v1/connections").json()["connections"][0]


def test_connect_resources_grants_and_disconnect(context):
    _app, client, _project = context
    connection = _connect(client)
    assert "secret-token" not in str(connection)
    resources = client.get(f"/api/v1/connections/{connection['id']}/resources")
    assert resources.json()["resources"][0]["id"] == "octo/hello"
    task = client.post("/api/v1/tasks", json={"title": "Read issues"}).json()
    path = f"/api/v1/connection-grants/task/{task['id']}"
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    saved = client.put(path, json={"grants": [grant]})
    assert saved.status_code == 200, saved.text
    assert client.get(path).json()["grants"][0]["connectionId"] == connection["id"]
    assert client.get(f"/api/v1/connections/{connection['id']}/usage").json()["usage"][0]["targetId"] == task["id"]
    assert client.delete(f"/api/v1/connections/{connection['id']}").status_code == 200
    assert client.get("/api/v1/connections").json()["connections"] == []


def test_routes_require_session(context):
    _app, client, _project = context
    client.cookies.clear()
    for path in ("connection-providers", "connections", "connections/x/resources", "connection-grants/task/x"):
        assert client.get(f"/api/v1/{path}").status_code == 401
    assert client.post("/api/v1/connections/authorizations", json={"provider": "github"}).status_code == 401


def test_grants_require_real_owned_targets(context):
    _app, client, _project = context
    assert client.put("/api/v1/connection-grants/task/missing", json={"grants": []}).status_code == 404
    assert client.put("/api/v1/connection-grants/computer/missing", json={"grants": []}).status_code == 400


def test_catalog_distinguishes_configured_and_unconfigured_providers(context):
    _app, client, _project = context
    response = client.get("/api/v1/connection-providers")
    assert response.status_code == 200
    assert {p["id"]: p["configured"] for p in response.json()["providers"]} == {
        "github": True, "gmail": False}


def test_mail_callback_and_run_broker(context, monkeypatch):
    provider = "gmail"
    app, client, project = context
    callback_path = f"/api/v1/connections/callback/{provider}"
    app.state.connections.configs[provider] = ConnectionConfig(provider, "client", "secret", "https://relay.example" + callback_path)
    monkeypatch.setattr(mail_oauth, "verify_identity", lambda *_:
        {"subject": "mailbox-1", "identity": "mail@example.com", "tenant": "tenant-1"})

    def reply(request):
        if request.method == "POST":
            return httpx.Response(200, json={"access_token": "private-access", "refresh_token": "private-refresh",
                "expires_in": 3600, "scope": PROVIDERS[provider].required_scope})
        path = request.url.path
        if path.endswith("/messages"):
            return httpx.Response(200, json={"messages": [{"id": "msg1"}]})
        if path.endswith("/messages/msg1"):
            payload = {"headers": [{"name": "Subject", "value": "Meeting"}]}
            if request.url.params["format"] == "full":
                html = b"<p>Private agenda</p><script>hidden</script>"
                payload.update(mimeType="multipart/mixed", parts=[
                    {"mimeType": "text/html", "body": {"data": base64.urlsafe_b64encode(html).decode()}},
                    {"mimeType": "text/plain", "filename": "notes.txt", "body": {"data": "bm90ZXM="}},
                ])
            else:
                assert request.url.params["format"] == "metadata"
                assert request.url.params.get_list("metadataHeaders") == ["From", "Subject"]
            return httpx.Response(200, json={"id": "msg1", "labelIds": ["INBOX"], "internalDate": "1710000000000",
                "payload": payload})
        raise AssertionError(str(request.url))

    monkeypatch.setattr(providers, "transport", httpx.MockTransport(reply))

    invalid = client.post("/api/v1/connections/authorizations", json={"provider": provider, "readMessageBodies": "false"})
    assert invalid.status_code == 400

    def start_callback(**params):
        start = client.post("/api/v1/connections/authorizations", json={"provider": provider, "readMessageBodies": True})
        assert start.status_code == 200, start.text
        state = parse_qs(urlsplit(start.json()["url"]).query)["state"][0]
        return client.get(callback_path, params={"state": state, **params}, follow_redirects=False)

    cancelled = start_callback(error="access_denied")
    assert cancelled.headers["location"] == "/settings/connections?connectionResult=cancelled"
    blocked = start_callback(error="admin_policy_enforced", error_description="Provider-only text")
    assert blocked.headers["location"] == "/settings/connections?connectionResult=organization_policy"
    callback = start_callback(code="oauth-code")
    assert callback.status_code == 303, callback.text
    [connection] = client.get("/api/v1/connections").json()["connections"]
    connection_id = connection["id"]
    assert callback.headers["location"] == f"/settings/connections?connectionResult=connected&connectionResultId={connection_id}"
    assert connection["readMessageBodies"] is True
    assert "private-" not in str(connection)

    grant = {"connectionId": connection_id, "resources": ["inbox"], "actions": list(PROVIDERS[provider].actions)}
    node = app.state.registry.monitor_nodes()[0]
    app.state.registry.register({**node, "sandboxId": node["id"], "token": "token_node_alice_github",
        "protocolVersion": 2, "supportedAgents": ["codex", "claude"],
        "capabilities": [*node["capabilities"], "service-connections", "work-results", "task-workspaces"]})
    thread = client.post("/api/v1/agent-runs", json={"taskGoal": "Summarize Inbox", "projectId": project["id"],
        "connectionGrants": [grant]})
    assert thread.status_code == 202, thread.text
    lease = next(row for row in app.state.daemon_store.take_queued_commands(node["id"]) if row["command"].get("connections"))
    credential = client.post(f"/api/v1/daemon-nodes/{node['id']}/commands/{lease['id']}/connections",
        json={"leaseId": lease["leaseId"]}, headers={"Authorization": "Bearer token_node_alice_github"})
    assert credential.status_code == 200, credential.text
    headers = {"Authorization": f"Bearer {credential.json()['token']}"}

    def tool(method, params=None):
        response = client.post("/api/v1/connection-tools", headers=headers,
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        assert response.status_code == 200, response.text
        return response.json()["result"]

    def call(action, arguments):
        return tool("tools/call", {"name": "connection_call", "arguments": {
            "connectionId": connection_id, "resource": "inbox", "action": f"{provider}.{action}", "arguments": arguments}})

    assert "receivedAfter" in tool("tools/list")["tools"][0]["description"]
    listed = json.loads(call("list_messages", {})["content"][0]["text"])
    assert "Private agenda" not in str(listed)
    assert listed["messages"][0]["subject"] == "Meeting"
    body = json.loads(call("get_message", {"messageId": listed["messages"][0]["id"]})["content"][0]["text"])
    assert body["body"] == "Private agenda"
    assert client.delete(f"/api/v1/connections/{connection_id}").status_code == 200
    assert call("list_messages", {})["content"][0]["text"] == "connection_unavailable"


def test_automation_occurrence_snapshots_grants_and_cannot_expand_them(context):
    app, client, project = context
    _enable_connections(app)
    connection = _connect(client)
    routine_response = client.post("/api/v1/tasks", json={"title": "Weekly issues", "projectId": project["id"],
        "isRoutine": True, "routineState": "active", "routineTriggers": []})
    assert routine_response.status_code == 201, routine_response.text
    routine = routine_response.json()
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    path = f"/api/v1/connection-grants/automation/{routine['id']}"
    assert client.put(path, json={"grants": [grant]}).status_code == 200
    occurrence = app.state.task_store.create_triggered_occurrence(routine["id"], run_date="2026-11-06",
        trigger_kind="manual", depth=0, context="Run now")
    assert occurrence
    grants_path = f"/api/v1/connection-grants/task/{occurrence['id']}"
    response = client.get(grants_path)
    assert len(response.json()["grants"]) == 1
    assert response.json()["readOnly"] is True
    assert client.put(grants_path, json={"grants": []}).status_code == 409
    assert client.delete(f"/api/v1/connections/{connection['id']}").status_code == 200
    assert app.state.task_store.get_task(routine["id"])["routinePauseReason"] == "connection_unavailable"


def test_run_bound_tools_check_lease_and_live_revocation(context):
    app, client, _project = context
    connection = _connect(client)
    thread = app.state.session_store.create_session({"workspacePath": "/workspace", "taskGoal": "Read issues", "ownerUserId": ALICE})
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    saved = client.put(f"/api/v1/connection-grants/thread/{thread['id']}", json={"grants": [grant]}).json()["grants"]
    node = app.state.registry.monitor_nodes()[0]
    command_id = new_database_id()
    app.state.daemon_store.enqueue_command(node["id"], {"id": command_id, "type": "run.start",
        "sessionId": thread["id"], "runId": new_database_id(), "agent": "codex", "taskGoal": "Read issues", "connections": saved})
    [lease] = app.state.daemon_store.take_queued_commands(node["id"])
    path = f"/api/v1/daemon-nodes/{node['id']}/commands/{command_id}/connections"
    node_headers = {"Authorization": "Bearer token_node_alice_github"}
    assert client.post(path, json={"leaseId": "wrong"}, headers=node_headers).status_code == 409
    response = client.post(path, json={"leaseId": lease["leaseId"]}, headers=node_headers)
    assert response.status_code == 200, response.text
    assert "secret-token" not in response.text
    headers = {"Authorization": f"Bearer {response.json()['token']}"}
    malformed = client.post("/api/v1/connection-tools", headers=headers, json={"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": "invalid"})
    assert malformed.status_code == 400
    tools = client.post("/api/v1/connection-tools", headers=headers, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert tools.status_code == 200, tools.text
    assert len(tools.json()["result"]["tools"]) == 1
    call = {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "connection_call", "arguments": {
        "connectionId": connection["id"], "action": "github.list_issues", "resource": "octo/hello", "arguments": {}}}}
    result = client.post("/api/v1/connection-tools", headers=headers, json=call)
    assert "Connections" in result.json()["result"]["content"][0]["text"]
    client.delete(f"/api/v1/connections/{connection['id']}")
    result = client.post("/api/v1/connection-tools", headers=headers, json=call)
    assert result.json()["result"]["isError"] is True
    assert client.post("/api/v1/connection-tools", json=call).status_code == 401


def test_task_creation_saves_access_atomically(context):
    app, client, _project = context
    connection = _connect(client)
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    response = client.post("/api/v1/tasks", json={"title": "Read issues", "connectionGrants": [grant]})
    assert response.status_code == 201, response.text
    task = response.json()
    assert len(client.get(f"/api/v1/connection-grants/task/{task['id']}").json()["grants"]) == 1
    before = len(app.state.task_store.list_tasks())
    response = client.post("/api/v1/tasks", json={"title": "Invalid access", "connectionGrants": [{**grant, "actions": ["arbitrary.http"]}]})
    assert response.status_code == 400, response.text
    assert len(app.state.task_store.list_tasks()) == before


def test_new_thread_saves_access_before_delivery(context):
    app, client, project = context
    connection = _connect(client)
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    node = _enable_connections(app)
    response = client.post("/api/v1/agent-runs", json={"taskGoal": "Read issues", "projectId": project["id"], "connectionGrants": [grant]})
    assert response.status_code == 202, response.text
    thread = response.json()
    saved = client.get(f"/api/v1/connection-grants/thread/{thread['id']}").json()["grants"]
    assert len(saved) == 1
    commands = app.state.daemon_store.take_queued_commands(node["id"])
    assert any(record["command"].get("connections") for record in commands)


def test_unavailable_service_pauses_before_automation_fires_and_prevents_resume(context):
    app, client, project = context
    _enable_connections(app)
    connection = _connect(client)
    routine = client.post("/api/v1/tasks", json={"title": "Read issues", "projectId": project["id"],
        "isRoutine": True, "routineState": "active", "routineTriggers": [], "connectionGrants": [{
            "connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}]}).json()
    stored = app.state.connections.store.get(ALICE, connection["id"])
    app.state.connections._unavailable(ALICE, stored)
    app.state.automation_store.enqueue_manual(routine["id"])
    automation_service(app.state.automation_store, app.state.context).tick(datetime.now(UTC))
    current = app.state.task_store.get_task(routine["id"])
    assert current.get("occurrenceIds", []) == []
    assert current["routinePauseReason"] == "connection_unavailable"
    assert client.post(f"/api/v1/tasks/{routine['id']}/automation/resume").status_code == 409


def test_admin_cannot_access_another_users_connections(context):
    _app, client, _project = context
    connection = _connect(client)
    assert client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"}).status_code == 200
    assert client.get("/api/v1/connections").json()["connections"] == []
    assert client.delete(f"/api/v1/connections/{connection['id']}").status_code == 404
    assert client.get(f"/api/v1/connections/{connection['id']}/resources").status_code == 404


def _enable_connections(app):
    node = app.state.registry.monitor_nodes()[0]
    app.state.registry.register({**node, "sandboxId": node["id"], "token": "token_node_alice_github",
        "protocolVersion": 2, "supportedAgents": ["codex", "claude"],
        "capabilities": [*node["capabilities"], "service-connections", "work-results", "task-workspaces"]})
    return node


def test_connection_grant_set_conflict_and_explicit_removal(context):
    _, client, _ = context
    connection = _connect(client)
    task = client.post("/api/v1/tasks", json={"title": "Two editors"}).json()
    url = f"/api/v1/connection-grants/task/{task['id']}"
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    saved = client.put(url, json={"grants": [grant], "expectedGrantIds": []}).json()["grants"]
    assert client.put(url, json={"grants": [], "expectedGrantIds": []}).status_code == 409
    task_url = f"/api/v1/tasks/{task['id']}"
    patch = {"title": "Stale", "connectionGrants": [], "expectedGrantIds": []}
    assert client.patch(task_url, json=patch).status_code == 409
    assert client.get(task_url).json()["title"] == "Two editors"
    assert client.get(url).json()["grants"] == saved
    patch["expectedGrantIds"] = [saved[0]["id"]]
    assert client.patch(task_url, json=patch).status_code == 200
    assert client.get(url).json()["grants"] == []


def test_old_computer_cannot_save_incompatible_automation(context):
    _, client, project = context
    connection = _connect(client)
    response = client.post("/api/v1/tasks", json={"title": "Check before dispatch", "isRoutine": True,
        "projectId": project["id"], "routineTriggers": [], "connectionGrants": [{"connectionId": connection["id"],
        "resources": ["octo/hello"], "actions": ["github.list_issues"]}]})
    assert response.status_code == 409 and "connection_client_update_required" in response.text


@pytest.mark.parametrize("runtime", ["codex", "claude", "opencode", "pi", "grok", "antigravity"])
def test_connection_runtime_capabilities(runtime):
    capabilities = ["service-connections"]
    node = {"capabilities": capabilities}
    assert bool(connection_runtime_error(node, runtime)) == (runtime not in ("codex", "claude"))
    capabilities.append("connection-adapters")
    assert connection_runtime_error(node, runtime) is None
    assert connection_runtime_error(node, "unknown") == "connection_runtime_unsupported"


def test_connection_workflow_grants_survive_retry(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        app.state.registry.register({**node, "protocolVersion": 1, "supportedAgents": ["codex", "claude"],
            "sandboxId": node["id"], "token": "token_node_here",
            "capabilities": [*node["capabilities"], "work-results", "service-connections"]})
        team, workflow = setup_definitions(client, project, payload)
        grant = {"connectionId": _connect(client)["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
        body = {"taskGoal": "Read issues", "teamId": team["id"], "workflowId": workflow["id"],
                "idempotencyKey": new_database_id(), "connectionGrants": [grant]}
        response = client.post("/api/v1/agent-runs", json=body)
        assert response.status_code == 202, response.text
        url = f"/api/v1/connection-grants/thread/{response.json()['id']}"
        saved = client.get(url).json()["grants"]
        assert saved[0]["connectionId"] == grant["connectionId"]
        assert client.put(url, json={"grants": [], "expectedGrantIds": [saved[0]["id"]]}).status_code == 200
        assert client.post("/api/v1/agent-runs", json=body).status_code == 202
        assert client.get(url).json()["grants"] == []


def test_issue_trigger_baseline_change_and_delivery(context, monkeypatch):
    app, client, project = context
    _enable_connections(app)
    connection = _connect(client)
    trigger = {"kind": "connection", "connectionId": connection["id"], "resource": "octo/hello", "on": "issue_state"}
    body = {"title": "Watch Issues", "projectId": project["id"], "isRoutine": True,
            "routineState": "active", "routineTriggers": [trigger]}
    assert client.post("/api/v1/tasks", json=body).status_code == 400
    response = client.post("/api/v1/tasks", json={**body, "connectionGrants": [
        {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}]})
    assert response.status_code == 201, response.text
    target = response.json()["id"]
    status_url = f"/api/v1/tasks/{target}/automation/connection-status"
    assert not client.get(status_url).json()["baselineReady"]
    service = automation_service(app.state.automation_store, app.state.context)
    poller = ConnectionPoller(service)
    issues = [{"number": 2, "state": "open"}]
    monkeypatch.setattr(providers, "recent_issues", lambda *_: issues)
    poller.tick()
    assert not app.state.automation_store.get_state(target)["pending"]
    baseline = client.get(status_url).json()
    assert baseline["baselineReady"] and baseline["checkedAt"] and baseline["matched"] == 0
    preview = "/api/v1/automations/connection-filter-preview"
    assert client.post(preview, json={"event": "new_mail", "filter": "me@example.org",
                                     "sample": "Me <ME@example.org>"}).json() == {"matches": True}
    assert client.post(preview, json={"event": "new_issue", "filter": "bug", "sample": "Bug"}).json() == {"matches": False}
    assert not app.state.automation_store.get_state(target)["pending"]
    issues[0]["state"] = "closed"
    now = datetime.now(UTC)
    row = claim_poll(poller.engine, now.timestamp() + 65)
    poller._poll(row, now)
    poller._poll(row, now)
    assert len(app.state.automation_store.get_state(target)["pending_events"]) == 1
    assert client.get(status_url).json()["pending"]
    assert service.tick(now) == 1
    task = app.state.task_store.get_task(target)
    assert len(task["occurrenceIds"]) == 1
    status = client.get(status_url).json()
    assert not status["pending"] and status["lastRunId"] == task["occurrenceIds"][0]
    assert 'closed' in app.state.task_store.get_task(task["occurrenceIds"][0])["description"]
    usage = client.get(f"/api/v1/connections/{connection['id']}/usage").json()["usage"]
    assert any(item["title"] == "Watch Issues" and item["lastResult"] == "ok" for item in usage)
    assert any(item["readOnly"] for item in usage)
    removed = client.put(f"/api/v1/connection-grants/automation/{target}",
                         json={"grants": [], "expectedGrantIds": [row["id"]]})
    assert removed.status_code == 200, removed.text
    assert app.state.task_store.get_task(target)["routinePauseReason"] == "connection_unavailable"
    assert client.post(f"/api/v1/tasks/{target}/automation/resume").status_code == 409


def test_inbox_trigger_matches_only_selected_sender(monkeypatch):
    now = datetime.now(UTC)
    state = {"trigger": {"on": "new_mail", "sender": "me@example.com"}, "since": "2026-01-01T00:00:00+00:00"}
    monkeypatch.setattr("relay.automations.connection_events.mail.inbox_since", lambda *_: ([
        {"sender": sender, "subject": "Test", "receivedAt": now.isoformat(), "id": "private"}
        for sender in ["Me <me@example.com>", "other@example.com"]], None))
    _, matches = observe("gmail", "token", state, now)
    assert len(matches) == 1 and "id" not in matches[0]


def test_inbox_poll_retains_cutoff_across_pages(monkeypatch):
    first = datetime.fromisoformat("2026-12-01T00:01:00+00:00")
    next_poll = datetime.fromisoformat("2026-12-01T00:02:00+00:00")
    state = {"trigger": {"on": "new_mail"}, "since": "2026-12-01T00:00:00+00:00"}

    def read(_provider, _token, since, cursor):
        assert since == state["since"]
        item = {"sender": "agent@example.org", "subject": "Hello", "receivedAt": first.isoformat()}
        return ([item], "next") if not cursor else ([{**item, "receivedAt": next_poll.isoformat()}], None)

    monkeypatch.setattr("relay.automations.connection_events.mail.inbox_since", read)
    pending, matches = observe("gmail", "token", state, first)
    assert pending["cursor"] == "next" and len(matches) == 1
    finished, matches = observe("gmail", "token", pending, next_poll)
    assert not matches
    assert finished == {"trigger": state["trigger"], "since": first.isoformat(), "filtered": 0}


def test_github_trigger_ignores_pull_requests_and_unmatched_labels(monkeypatch):
    since = "2026-12-01T00:00:00+00:00"
    issue = {"number": 1, "state": "open", "labels": [{"name": "bug"}], "created_at": "2026-12-01T00:00:10Z"}
    monkeypatch.setattr(providers, "recent_issues", lambda *_: [
        issue, {**issue, "number": 2, "pull_request": {}}, {**issue, "number": 3, "labels": []}])
    state = {"trigger": {"on": "new_issue", "resource": "octo/hello", "label": "bug"}, "since": since}
    after, events = observe("github", "token", state, datetime.now(UTC))
    assert events == [{"number": 1, "state": "open", "repository": "octo/hello"}]
    assert not observe("github", "token", after, datetime.now(UTC))[1]


@pytest.mark.parametrize("automation", [False, True])
def test_task_run_delivers_selected_connection(context, automation):
    app, client, project = context
    node = _enable_connections(app)
    connection = _connect(client)
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    body = {"title": "Read issues", "projectId": project["id"], "connectionGrants": [grant]}
    if automation:
        body.update(isRoutine=True, routineState="active", routineTriggers=[])
    created = client.post("/api/v1/tasks", json=body)
    assert created.status_code == 201, created.text
    started = client.post(f"/api/v1/tasks/{created.json()['id']}/runs", json={})
    assert started.status_code == 202, started.text
    [lease] = [row for row in app.state.daemon_store.take_queued_commands(node["id"])
               if row["command"]["type"] == "run.start"]
    thread_id = lease["command"]["sessionId"]
    task_id = created.json()["id"]
    if automation:
        [task_id] = app.state.task_store.get_task(task_id)["occurrenceIds"]
    access = client.get(f"/api/v1/connection-grants/task/{task_id}").json()
    [saved] = access["grants"]
    assert saved["connectionId"] == connection["id"]
    assert lease["command"].get("connections") == [saved]
    thread_path = f"/api/v1/connection-grants/thread/{thread_id}"
    assert client.get(thread_path).json() == access
    if automation:
        assert client.put(thread_path, json={"grants": []}).status_code == 409

    credential = client.post(f"/api/v1/daemon-nodes/{node['id']}/commands/{lease['id']}/connections",
        json={"leaseId": lease["leaseId"]}, headers={"Authorization": "Bearer token_node_alice_github"})
    assert credential.status_code == 200, credential.text
    result = client.post("/api/v1/connection-tools", headers={"Authorization": f"Bearer {credential.json()['token']}"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "connection_call",
            "arguments": {"connectionId": connection["id"], "action": "github.list_issues",
                          "resource": "octo/hello", "arguments": {}}}})
    assert "Connections" in result.json()["result"]["content"][0]["text"]


def _shared_thread(app, client):
    connection = _connect(client)
    grant = {"connectionId": connection["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
    first = client.post("/api/v1/tasks", json={"title": "First", "connectionGrants": [grant]}).json()["id"]
    second = client.post("/api/v1/tasks", json={"title": "Second"}).json()["id"]
    thread = app.state.session_store.create_session({"workspacePath": "/workspace", "ownerUserId": ALICE,
        "originTaskId": first, "taskGoal": "First"})
    for task_id in (first, second):
        app.state.task_store.link_session(task_id, thread["id"])
    return thread, first, second, grant


@pytest.mark.parametrize("deleted", [True, False])
def test_retained_thread_does_not_inherit_detached_task_access(context, deleted, monkeypatch):
    app, client, _ = context
    thread, first, _, grant = _shared_thread(app, client)
    path = f"/api/v1/connection-grants/thread/{thread['id']}"
    with monkeypatch.context() as patch:
        patch.setattr(app.state.session_store, "get_session_header", lambda *_: pytest.fail("Full Thread snapshot"))
        assert client.get(path).json()["targetId"] == first
    resolve = app.state.registry.connection_grant_resolver
    assert resolve(thread, {})[0]["connectionId"] == grant["connectionId"]
    if deleted:
        app.state.task_store.delete_task(first)
    else:
        app.state.task_store.unlink_session(first, thread["id"])
    assert resolve(thread, {}) == []
    assert client.get(path).json()["grants"] == []
    assert client.put(path, json={"grants": [grant]}).status_code == 409


def test_shared_thread_edits_only_the_executing_task(context):
    app, client, _ = context
    thread, first, second, grant = _shared_thread(app, client)
    node = _enable_connections(app)
    run = app.state.daemon_store.create_run_request({"sessionId": thread["id"], "taskId": second,
        "nodeId": node["id"], "taskGoal": "Second", "assignments": [], "state": {}})
    path = f"/api/v1/connection-grants/thread/{thread['id']}"
    assert client.get(path).json()["targetId"] == second
    assert app.state.registry.connection_grant_resolver(thread, run) == []
    assert client.put(path, json={"grants": [grant], "expectedTargetId": first}).status_code == 409
    saved = client.put(path, json={"grants": [grant], "expectedTargetId": second}).json()["grants"]
    assert app.state.registry.connection_grant_resolver(thread, run) == saved
    assert client.get(f"/api/v1/connection-grants/task/{first}").json()["grants"] != saved


def test_settings_can_revoke_legacy_thread_grant_without_changing_task(context):
    app, client, _ = context
    thread, first, _, grant = _shared_thread(app, client)
    [old] = app.state.connections.set_grants(ALICE, "thread", thread["id"], [grant])
    path = f"/api/v1/connection-grants/thread/{thread['id']}/{old['id']}"
    response = client.delete(path)
    assert response.status_code == 200, response.text
    assert not app.state.connections.grants(ALICE, "thread", thread["id"])
    assert app.state.connections.grants(ALICE, "task", first)
    assert client.delete(path).status_code == 409


def test_remove_access_with_disconnected_sibling(context):
    app, client, _ = context
    connection = _connect(client)
    other = new_database_id()
    app.state.connections.store.save(ALICE, {**connection, "id": other}, None)
    grants = [{"connectionId": cid, "resources": ["octo/hello"], "actions": ["github.list_issues"]}
              for cid in (connection["id"], other)]
    task = client.post("/api/v1/tasks", json={"title": "Both", "connectionGrants": grants}).json()
    url = f"/api/v1/connection-grants/task/{task['id']}"
    rows = client.get(url).json()["grants"]
    [retained] = [row for row in rows if row["connectionId"] == other]
    app.state.connections.disconnect(ALICE, other)
    baseline = {"expectedGrantIds": [row["id"] for row in rows]}
    changed = {**retained, "resources": ["octo/other"]}
    assert client.put(url, json={**baseline, "grants": [changed]}).status_code == 400
    result = client.put(url, json={**baseline, "grants": [retained]})
    assert result.status_code == 200, result.text
    assert result.json()["grants"] == [retained]


def test_independent_workflow_validates_and_saves_grants_before_admission(monkeypatch):
    with unified_world(monkeypatch) as (app, client, node, _, project, payload):
        workflow = client.post("/api/v1/workflows", json={
            "name": "Read", "projectId": project["id"],
            "workflowSteps": [{**payload["workflowSteps"][0], "requiresApproval": False}],
        }).json()["workflow"]
        grant = {"connectionId": _connect(client)["id"], "resources": ["octo/hello"], "actions": ["github.list_issues"]}
        path = f"/api/v1/workflows/{workflow['id']}/runs"
        body = {"requestId": new_database_id(), "taskGoal": "Read issues", "connectionGrants": [grant]}
        assert client.post(path, json={**body, "connectionGrants": [{**grant, "actions": ["unknown"]}]}).status_code == 400
        assert client.post(path, json=body).status_code == 409
        app.state.registry.register({**node, "protocolVersion": 1, "supportedAgents": ["codex", "claude"],
            "sandboxId": node["id"], "token": "token_node_here",
            "capabilities": [*node["capabilities"], "work-results", "service-connections"]})
        response = client.post(path, json=body)
        assert response.status_code == 201, response.text
        url = f"/api/v1/connection-grants/thread/{response.json()['id']}"
        [saved] = client.get(url).json()["grants"]
        assert saved["connectionId"] == grant["connectionId"]
        [lease] = [row for row in app.state.daemon_store.take_queued_commands(node["id"])
                   if row["command"]["type"] == "run.start"]
        assert lease["command"]["connections"] == [saved]
        assert client.put(url, json={"grants": [], "expectedGrantIds": [saved["id"]]}).status_code == 200
        assert client.post(path, json=body).status_code == 201
        assert client.get(url).json()["grants"] == []
