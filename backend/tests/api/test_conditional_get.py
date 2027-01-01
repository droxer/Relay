from __future__ import annotations

from datetime import UTC, datetime, timedelta
from hashlib import sha256

from fastapi.testclient import TestClient
from relay.api.conditional_get import POLLED_LISTS, etag_matches, weak_etag
from relay.app import create_app
from relay.persistence.events import relay_event


def _client(monkeypatch, tmp_path) -> TestClient:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    client = TestClient(create_app(str(tmp_path / "state")))
    assert client.post(
        "/api/v1/auth/bootstrap",
        json={"token": "admin_token", "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"},
    ).status_code == 200
    return client


def test_an_unchanged_polled_list_answers_304(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    for path in sorted(POLLED_LISTS):
        first = client.get(path)
        assert first.status_code == 200, path
        etag = first.headers["etag"]
        assert etag.startswith('W/"'), path
        # Stored by the browser and revalidated, never served stale.
        assert first.headers["cache-control"] == "private, no-cache", path
        again = client.get(path, headers={"If-None-Match": etag})
        assert again.status_code == 304, path
        assert again.content == b""
        assert again.headers["etag"] == etag


def test_a_changed_list_answers_200_with_a_new_etag(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    before = client.get("/api/v1/tasks")
    assert client.post("/api/v1/tasks", json={"title": "Write the brief"}).status_code == 201
    after = client.get("/api/v1/tasks", headers={"If-None-Match": before.headers["etag"]})
    assert after.status_code == 200
    assert after.headers["etag"] != before.headers["etag"]
    assert [task["title"] for task in after.json()["tasks"]] == ["Write the brief"]


def test_web_computer_inventory_revalidates_while_only_age_changes(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    owner = client.get("/api/v1/auth/me").json()["user"]["userId"]
    registration = client.post("/api/v1/daemon-node-registrations", json={
        "sandboxId": "etag-node", "userId": owner, "token": "etag-node-token",
        "workspacePath": "/etag-workspace", "protocolVersion": 1, "status": "ready",
    })
    assert registration.status_code == 200, registration.text

    registry = client.app.state.registry
    liveness = registry._liveness
    monkeypatch.setattr(registry, "_liveness", lambda node: {**liveness(node), "lastSeenAgeMs": 1})
    legacy = client.get("/api/v1/daemon-nodes")
    assert legacy.json()["nodes"][0]["lastSeenAgeMs"] == 1
    projected = client.get("/api/v1/daemon-nodes?view=web")
    [node] = projected.json()["nodes"]
    assert node["lastSeenAt"]
    assert "lastSeenAgeMs" not in node
    assert "lastPollAgeMs" not in node

    monkeypatch.setattr(registry, "_liveness", lambda node: {**liveness(node), "lastSeenAgeMs": 2})
    headers = {"If-None-Match": projected.headers["etag"]}
    assert client.get("/api/v1/daemon-nodes?view=web", headers=headers).status_code == 304

    monkeypatch.setattr(registry, "_liveness", lambda node: {
        **liveness(node), "lastSeenAgeMs": 60001, "online": False, "stale": True,
    })
    changed = client.get("/api/v1/daemon-nodes?view=web", headers=headers)
    assert changed.status_code == 200
    assert changed.json()["nodes"][0]["online"] is False


def test_computer_inventory_reads_validated_runtime_subscription_usage(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    owner = client.get("/api/v1/auth/me").json()["user"]["userId"]
    registration = {
        "sandboxId": "usage-node", "userId": owner, "token": "usage-node-token",
        "workspacePath": "/usage-workspace", "protocolVersion": 1, "supportedAgents": ["codex"],
    }
    assert client.post("/api/v1/daemon-node-registrations", json=registration).status_code == 200
    path = "/api/v1/daemon-nodes?view=web"
    before = client.get(path)
    checked = "2026-12-04T05:00:00.000Z"
    window = {"minutes": 300, "usedPercent": 0, "resetsAt": "2026-12-04T10:00:00.000Z"}
    reading = {"checkedAt": checked, "windows": [window]}
    payload = {**registration, "agentSubscriptionUsage": {
        "codex": {
            **reading, "accountEmail": "private@example.com", "windows": [
                {**window, "token": "provider-secret"}, {**window, "usedPercent": True},
            ],
        },
    }}
    assert client.post("/api/v1/daemon-node-registrations", json=payload).status_code == 200
    after = client.get(path, headers={"If-None-Match": before.headers["etag"]})
    assert after.status_code == 200
    assert after.json()["nodes"][0]["agentDetails"]["codex"]["subscriptionUsage"] == reading
    other_view = client.get("/api/v1/daemon-nodes").json()["nodes"][0]
    assert "subscriptionUsage" not in other_view.get("agentDetails", {}).get("codex", {})
    assert client.post("/api/v1/daemon-node-registrations", json={**registration, "runtimeMetadataPending": True}).status_code == 200
    assert client.get(path).json()["nodes"][0]["agentDetails"]["codex"]["subscriptionUsage"] == reading
    assert client.post("/api/v1/daemon-node-registrations", json=registration).status_code == 200
    assert "subscriptionUsage" not in client.get(path).json()["nodes"][0].get("agentDetails", {}).get("codex", {})


def test_thread_detail_revalidates_without_storing_transcripts_in_http_cache(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    thread = client.post("/api/v1/threads", json={"taskGoal": "Write the brief"}).json()
    thread_id = thread["id"]
    path = f"/api/v1/threads/{thread_id}"
    compact = f"{path}?view=transcript"
    store = client.app.state.session_store
    output = "\n".join(f"Earlier output {sha256(str(line).encode()).hexdigest()}" for line in range(2048))
    store.append_event(thread_id, relay_event("agent.started", thread_id, {"runId": "run", "agent": "codex"}))
    store.append_event(thread_id, relay_event("agent.output", thread_id, {
        "runId": "run", "agent": "codex", "stream": "stdout", "text": output, "sequence": 0,
    }))
    store.append_event(thread_id, relay_event("agent.completed", thread_id, {
        "runId": "run", "agent": "codex", "agentLog": output, "status": "completed", "exitCode": 0,
    }))
    full = client.get(path)
    before = client.get(compact)
    assert before.status_code == 200
    assert before.headers["cache-control"] == "no-store"
    original = before.json()
    assert original["events"] == full.json()["events"]
    assert "agentLog" not in original["agentRuns"][0]
    assert full.json()["agentRuns"][0]["agentLog"] == output
    headers = {
        "If-None-Match": before.headers["etag"],
        "X-Relay-Thread-Events": f"0:{len(original['events'])}:{original['eventsRevision']}",
    }
    unchanged = client.get(compact, headers=headers)
    assert unchanged.status_code == 304
    assert unchanged.content == b""
    assert unchanged.headers["cache-control"] == "no-store"

    assert client.post(
        f"{path}/queue", json={"action": "enqueue", "id": "message", "text": "A follow-up"},
    ).status_code == 200
    changed = client.get(compact, headers=headers)
    assert changed.status_code == 200
    assert changed.headers["etag"] != headers["If-None-Match"]
    delta = changed.json()
    assert delta["messageQueue"]["messages"][0]["text"] == "A follow-up"
    assert delta["eventOffset"] == len(original["events"])
    assert [event["type"] for event in delta["events"]] == ["session.queue"]
    assert len(changed.content) < len(before.content) // 10
    assert int(changed.headers["content-length"]) < int(before.headers["content-length"]) // 10

    store.compact_completed_run_output(older_than=datetime.now(UTC) + timedelta(minutes=1))
    rewritten = client.get(compact, headers={
        "If-None-Match": changed.headers["etag"],
        "X-Relay-Thread-Events": f"0:{delta['eventCount']}:{delta['eventsRevision']}",
    })
    assert rewritten.status_code == 200
    assert rewritten.json()["eventOffset"] == 0
    assert any(event.get("compacted") for event in rewritten.json()["events"])

    client.post("/api/v1/auth/logout")
    rejected = client.get(compact, headers={"If-None-Match": changed.headers["etag"]})
    assert rejected.status_code == 401
    assert "etag" not in rejected.headers


def test_compact_read_doubles_event_capacity_only_for_the_recent_window(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    thread_id = client.post("/api/v1/threads", json={"taskGoal": "Many short events"}).json()["id"]
    store = client.app.state.session_store
    for index in range(500):
        event = relay_event("agent.output", thread_id, {
            "runId": "agent", "agent": "codex", "stream": "stdout", "text": str(index), "sequence": index,
        })
        store.append_event(thread_id, event, hydrate_events=False)

    path = f"/api/v1/threads/{thread_id}?view=transcript&window=compact"
    recent = client.get(path).json()
    assert len(recent["events"]) == 320
    older = client.get(f"{path}&before={recent['eventStart']}").json()
    assert len(older["events"]) == 160
    assert older["eventCount"] == recent["eventStart"]
    assert [event["sequence"] for event in older["events"] + recent["events"]] == list(range(20, 500))


def test_cold_transcript_load_reads_a_bounded_tail_and_pages_back(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    thread_id = client.post("/api/v1/threads", json={"taskGoal": "Long running thread"}).json()["id"]
    store = client.app.state.session_store
    expected = [event["id"] for event in store.get_session(thread_id)["events"]]
    start = relay_event("agent.started", thread_id, {"runId": "agent", "agent": "codex", "brief": "Dispatch-only instructions"})
    store.append_event(thread_id, start, hydrate_events=False)
    expected.append(start["id"])
    for index in range(24):
        event = relay_event("agent.output", thread_id, {
            "runId": "agent", "agent": "codex", "stream": "stdout",
            "text": f"{index} " + "x" * 48_000, "sequence": index,
        })
        store.append_event(thread_id, event, hydrate_events=False)
        expected.append(event["id"])

    def reject_full_read(_session_id):
        raise AssertionError("the paged transcript must skip full event hydration")

    monkeypatch.setattr(store, "get_session", reject_full_read)
    path = f"/api/v1/threads/{thread_id}?view=transcript"
    legacy = client.get(path)
    tail = client.get(f"{path}&window=compact")
    assert tail.status_code == 200
    assert len(tail.json()["events"]) == 5
    assert len(tail.content) < 275_000
    assert len(tail.content) < len(legacy.content)
    page = tail.json()
    assert legacy.json()["agentRuns"][0]["brief"] == "Dispatch-only instructions"
    assert "brief" not in page["agentRuns"][0]
    assert 0 < page["eventStart"] < page["eventCount"]
    assert page["eventCount"] == len(expected)
    event_ids = [event["id"] for event in page["events"]]
    assert event_ids[-1] == expected[-1]
    while page["eventStart"]:
        page_start = page["eventStart"]
        older = client.get(f"{path}&before={page_start}")
        assert older.status_code == 200
        assert len(older.content) < 400_000
        page = older.json()
        assert page["eventStart"] < page_start
        event_ids = [event["id"] for event in page["events"]] + event_ids
    assert event_ids == expected


def test_unlisted_and_secret_bearing_routes_stay_no_store(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    sandboxes = client.get("/api/v1/sandboxes")
    assert sandboxes.headers["cache-control"] == "no-store"
    assert "etag" not in sandboxes.headers
    # Errors are never cached either.
    client.post("/api/v1/auth/logout")
    rejected = client.get("/api/v1/tasks")
    assert rejected.status_code == 401
    assert "etag" not in rejected.headers
    assert rejected.headers["cache-control"] == "no-store"


def test_weak_comparison_accepts_either_form_and_lists():
    etag = weak_etag(b"{}")
    assert etag_matches(etag, etag)
    assert etag_matches(etag[2:], etag)
    assert etag_matches(b'W/"other", ' + etag, etag)
    assert etag_matches(b"*", etag)
    assert not etag_matches(b'W/"other"', etag)


def test_browser_validator_revalidates_with_a_simple_get(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    path = "/api/v1/threads"
    initial = client.get(path, params={"view": "summary"})
    unchanged = client.get(path, params={
        "view": "summary", "relayRevision": initial.headers["etag"],
    })
    assert unchanged.status_code == 304
    assert unchanged.content == b""
    client.post("/api/v1/auth/logout")
    assert client.get(path, params={"relayRevision": initial.headers["etag"]}).status_code == 401


def test_live_thread_head_reuses_only_matching_rows(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    path = "/api/v1/threads?view=summary&limit=20&include=activity"
    for i in range(4):
        client.post("/api/v1/threads", json={"taskGoal": f"Task {i}"})
    store = client.app.state.session_store
    # A live execution needs the final projection even on an unchanged page.
    monkeypatch.setattr(store, "summary_page_stamp", lambda **kwargs: None)
    initial = client.get(path + "&relayRows=1")
    rows = initial.json()["sessions"]
    assert len(rows) == 4
    known = path + "&relayRows=1"
    validator = {"If-None-Match": initial.headers["etag"]}
    assert client.get(known, headers=validator).status_code == 304
    thread = rows[-1]["id"]
    assert client.patch(f"/api/v1/threads/{thread}", json={"title": "Moved"}).is_success
    changed = client.get(known, headers=validator)
    assert changed.headers["cache-control"] == "no-store"
    delta = changed.json()
    assert delta["baseRevision"] == initial.headers["etag"]
    assert delta["sessions"][0]["title"] == "Moved"
    assert delta["sessions"][1:] == [0, 1, 2]
    full = client.get(path).json()
    assert [rows[r] if isinstance(r, int) else r for r in delta["sessions"]] == full["sessions"]
    assert delta["homeTaskNeedsYou"] == full["homeTaskNeedsYou"]
    assert client.get(path + "&relayRows=invalid").json() == full
    assert client.get(known, headers={"If-None-Match": 'W/"unknown"'}).json() == full
    assert client.get(known, headers={"If-None-Match": changed.headers["etag"]}).status_code == 304
    client.post("/api/v1/auth/logout")
    assert client.get(known).status_code == 401


def test_unchanged_thread_page_skips_building_summaries(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    client.post("/api/v1/threads", json={"taskGoal": "Write the brief"})
    path = "/api/v1/threads?view=summary&limit=20&include=activity"
    initial = client.get(path)
    validator = {"If-None-Match": initial.headers["etag"]}

    def unexpected_page(**_kwargs):
        raise AssertionError("An unchanged thread list must skip building summaries")

    with monkeypatch.context() as scoped:
        scoped.setattr(client.app.state.session_store, "list_session_summary_page", unexpected_page)
        scoped.setattr(client.app.state.task_store, "thread_list_task_links", unexpected_page)
        scoped.setattr(client.app.state.task_store, "count_home_tasks_needing_attention", unexpected_page)
        assert client.get(path, headers=validator).status_code == 304

    task = client.post("/api/v1/tasks", json={"title": "Needs review"}).json()
    client.app.state.task_store.update_task(task["id"], {"status": "review"})
    activity_changed = client.get(path, headers=validator)
    assert activity_changed.status_code == 200
    assert activity_changed.json()["homeTaskNeedsYou"] == 1
    store = client.app.state.task_store
    store.link_session(task["id"], initial.json()["sessions"][0]["id"])
    linked = client.get(path, headers={"If-None-Match": activity_changed.headers["etag"]})
    assert linked.json()["sessions"][0]["taskActivity"]["origin"]["title"] == "Needs review"
    store.update_task(task["id"], {"title": "Renamed"})
    renamed = client.get(path, headers={"If-None-Match": linked.headers["etag"]})
    assert renamed.json()["sessions"][0]["taskActivity"]["origin"]["title"] == "Renamed"

    assert client.post("/api/v1/threads", json={"taskGoal": "New thread"}).status_code == 201
    assert client.get(path, headers={"If-None-Match": renamed.headers["etag"]}).status_code == 200


def test_task_directory_revalidates_before_hydrating_pages(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    assert client.post("/api/v1/tasks", json={"title": "Write the brief"}).status_code == 201

    def unexpected(*_args, **_kwargs):
        raise AssertionError("An unchanged directory must skip page construction")

    store = client.app.state.task_store
    for suffix, method in (
        ("", "list_task_record_page"),
        ("?view=summary", "list_task_summaries"),
        ("?view=summary&scope=issues&layout=list", "issue_page"),
        ("?view=summary&scope=automations&layout=list", "automation_page"),
    ):
        path = "/api/v1/tasks" + suffix
        initial = client.get(path)
        assert initial.status_code == 200
        with monkeypatch.context() as patch:
            patch.setattr(store, method, unexpected)
            result = client.get(path, headers={"If-None-Match": initial.headers["etag"]})
        assert result.status_code == 304


def test_automation_validator_expires_when_schedule_becomes_due(monkeypatch, tmp_path):
    from relay.api.tasks import automation_lists

    client = _client(monkeypatch, tmp_path)
    owner = client.get("/api/v1/auth/me").json()["user"]["userId"]
    instant = datetime(2026, 12, 10, 9, tzinfo=UTC)

    class Clock(datetime):
        current = instant - timedelta(seconds=1)

        @classmethod
        def now(cls, tz=None):
            return cls.current

    monkeypatch.setattr(automation_lists, "datetime", Clock)
    routine = client.app.state.task_store.create_task({
        "ownerUserId": owner, "title": "Check schedule", "isRoutine": True, "routineState": "active",
        "routineTriggers": [{"kind": "schedule", "schedule": {"timezone": "UTC", "repeat": {"every": "day", "at": "09:00"}}}],
        "routineNextRunAt": instant.isoformat(),
    })
    path = "/api/v1/tasks?view=summary&scope=automations&layout=list"
    first = client.get(path)
    assert first.json()["states"][routine["id"]] == "scheduled"
    headers = {"If-None-Match": first.headers["etag"]}
    assert client.get(path, headers=headers).status_code == 304
    Clock.current = instant
    changed = client.get(path, headers=headers)
    assert changed.status_code == 200
    assert changed.json()["states"][routine["id"]] == "due"


def test_task_validator_includes_wip_overrides(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    owner = client.get("/api/v1/auth/me").json()["user"]["userId"]
    path = "/api/v1/tasks?view=summary"
    first = client.get(path)
    client.app.state.auth_store.update_user(owner, max_concurrent_tasks=13)
    second = client.get(path, headers={"If-None-Match": first.headers["etag"]})
    assert second.status_code == 200
    assert second.json()["flowPolicy"]["wipLimit"] == 13


def test_compact_transcript_validates_artifact_prefix_independently(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    thread_id = client.post("/api/v1/threads", json={"taskGoal": "Reports"}).json()["id"]
    path = f"/api/v1/threads/{thread_id}?view=transcript&window=compact"
    store = client.app.state.session_store

    def add(name):
        store.append_event(thread_id, relay_event("artifact.created", thread_id, {
            "artifact": {"id": name, "kind": "workspace_file", "path": name, "title": name},
        }))

    add("one")
    first = client.get(path).json()
    known = f"&relayArtifacts=1:{first['artifactsRevision']}"
    assert client.get(path + known).json()["artifacts"] == []
    add("two")
    delta = client.get(path + known).json()
    assert delta["artifactOffset"] == 1 and delta["artifactTotal"] == 2
    assert [item["id"] for item in delta["artifacts"]] == ["two"]
    reset = client.get(path + "&relayArtifacts=1:" + "0" * 64).json()
    assert reset["artifactOffset"] == 0
    assert [item["id"] for item in reset["artifacts"]] == ["one", "two"]


def test_compact_stop_keeps_transcript_window_and_reuses_artifacts(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    thread_id = client.post("/api/v1/threads", json={"taskGoal": "Stop"}).json()["id"]
    path = f"/api/v1/threads/{thread_id}"
    store = client.app.state.session_store
    store.append_event(thread_id, relay_event("artifact.created", thread_id, {
        "artifact": {"id": "file", "kind": "workspace_file", "path": "file", "title": "Report"},
    }))
    revision = client.get(path + "?view=transcript&window=compact").json()["artifactsRevision"]
    def reject_full_read(*_args, **_kwargs):
        raise AssertionError("A compact write must not load the full transcript")

    monkeypatch.setattr(store, "get_session", reject_full_read)
    for action, body in [("cancellations", {}), ("decisions", {"kind": "approve"})]:
        response = client.post(f"{path}/{action}?view=compact&relayArtifacts={revision}", json=body)
        assert response.is_success, response.text
        data = response.json()
        assert data["unchangedArtifacts"] == revision and "artifacts" not in data
        assert data["eventStart"] + len(data["events"]) == data["eventCount"]

    for body in ({"title": "Updated"}, {"title": "Updated"}, {"title": "Final", "archived": True}, {"archived": True}):
        response = client.patch(f"{path}?view=compact&relayArtifacts={revision}", json=body)
        assert response.is_success, response.text
        data = response.json()
        assert data["unchangedArtifacts"] == revision and "artifacts" not in data
        assert data["eventStart"] + len(data["events"]) == data["eventCount"]
        assert all(data[key] == value for key, value in body.items())


def test_compact_write_only_derives_exact_artifact_links():
    from types import SimpleNamespace
    from fastapi.responses import JSONResponse
    import json
    from relay.api.threads.transcript import compact_mutation_snapshot, transcript_response

    artifacts = [{"id": str(i), "agentRunId": "r"} for i in range(1000)]
    ids = [item["id"] for item in artifacts]
    runs = [{"id": "r", "artifactIds": ids}, {"id": "legacy", "artifactIds": ["unmatched"]}]
    header = {"id": "thread", "eventCount": 0, "artifacts": artifacts, "agentRuns": runs}
    digest = sha256(JSONResponse(artifacts).body).hexdigest()
    store = SimpleNamespace(read_transcript_page=lambda *_args, **_kwargs: (0, []))
    result = compact_mutation_snapshot(store, header, SimpleNamespace(query_params={"relayArtifacts": digest}))
    assert result["deriveArtifactIds"]
    assert result["agentRuns"] == [{"id": "r"}, runs[1]]
    assert header["agentRuns"][0]["artifactIds"] == ids
    assert len(JSONResponse(result).body) < 512
    full = compact_mutation_snapshot(store, header, SimpleNamespace(query_params={"relayArtifacts": "stale"}))
    assert full["artifacts"] == artifacts and full["agentRuns"] == runs
    cold = json.loads(transcript_response(SimpleNamespace(query_params={}, headers={}),
                                          {**header, "events": [], "eventStart": 0}, compact=True).body)
    assert cold["deriveArtifactIds"] and cold["agentRuns"] == [{"id": "r"}, runs[1]]
    assert cold["artifacts"] == artifacts


def test_history_queue_and_stream_skip_full_snapshot(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    thread_id = client.post("/api/v1/threads", json={"taskGoal": "Read projections"}).json()["id"]
    path = f"/api/v1/threads/{thread_id}"
    done = client.post(path + "/decisions", json={"kind": "mark_done"}).json()
    store = client.app.state.session_store
    count = len(done["events"])

    def reject_snapshot(*args, **kwargs):
        raise AssertionError("Read the entire Thread snapshot to authorize a bounded request")

    monkeypatch.setattr(store, "get_session_header", reject_snapshot)
    page = client.get(path + f"?view=transcript&before={count}")
    assert page.json()["events"] == done["events"]
    assert client.get(path + "/queue?view=versioned").json() == {
        "messages": [], "paused": False, "eventCount": count,
    }
    assert client.get(path + "/events").status_code == 200
    assert client.get("/api/v1/threads/missing/queue").status_code == 404


def test_legacy_thread_page_revalidates_against_computer_identity(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    state = client.app.state
    store = state.session_store
    store.create_session({
        "workspacePath": str(tmp_path), "taskGoal": "Legacy Thread",
        "ownerUserId": state.auth_store.resolve_user_id("admin"), "daemonNodeId": "old-runtime",
    })
    identities = {}

    def resolve(runtime_ids):
        assert runtime_ids == {"old-runtime"}
        return identities.copy()

    monkeypatch.setattr(state.registry.daemon_store, "historical_managed_node_ids", resolve)
    path = "/api/v1/threads?view=summary"
    initial = client.get(path)
    assert initial.json()["sessions"][0]["computerId"] is None
    validator = {"If-None-Match": initial.headers["etag"]}

    def unexpected_page(**_kwargs):
        raise AssertionError("Unchanged legacy identity must not rebuild the page")

    with monkeypatch.context() as scoped:
        scoped.setattr(store, "list_session_summary_page", unexpected_page)
        assert client.get(path, headers=validator).status_code == 304

    identities["old-runtime"] = "computer-one"
    changed = client.get(path, headers=validator)
    assert changed.status_code == 200
    assert changed.json()["sessions"][0]["computerId"] == "managed:computer-one"


def test_large_run_history_is_reused_on_both_reads_and_writes():
    from types import SimpleNamespace
    from relay.api.threads.transcript import compact_mutation_snapshot, transcript_response

    store = SimpleNamespace(read_transcript_page=lambda *a, **kw: (0, []))
    runs = [{"id": str(i), "result": "x" * 2048} for i in range(100)]
    snapshot = {"id": "one", "eventStart": 0, "eventCount": 0, "events": [], "agentRuns": runs}
    request = SimpleNamespace(query_params={}, headers={})
    import json
    first = json.loads(transcript_response(request, snapshot, compact=True).body)
    request.query_params["relayHistory"] = first["historyRevision"]
    runs[-1]["result"] = "changed"
    for result in [compact_mutation_snapshot(store, snapshot, request),
                   json.loads(transcript_response(request, snapshot, compact=True).body)]:
        assert result["agentRuns"] == runs[-1:]
        assert result["historyOffset"] == [99, 0]
    runs[0]["result"] = "older update"
    assert compact_mutation_snapshot(store, snapshot, request)["agentRuns"] == runs


def test_write_reuses_only_verified_event_prefix():
    from types import SimpleNamespace
    from relay.api.threads.transcript import compact_mutation_snapshot
    from starlette.responses import JSONResponse

    events = [{"id": "old", "text": "large" * 10000}, {"id": "new"}]
    store = SimpleNamespace(read_transcript_page=lambda *a, **kw: (50, events))
    token = "50:1:" + sha256(JSONResponse(events[:1]).body).hexdigest()
    request = SimpleNamespace(query_params={"relayEvents": token})
    session = {"id": "one", "eventCount": 52}
    result = compact_mutation_snapshot(store, session, request)
    assert result["eventOffset"] == 51 and result["events"] == events[1:]
    events[0]["text"] = "corrected"
    assert compact_mutation_snapshot(store, session, request)["events"] == events


def test_sliding_window_reuses_only_a_verified_overlap():
    import json
    from types import SimpleNamespace
    from relay.api.threads.transcript import compact_mutation_snapshot, transcript_response

    events = [{"id": str(i), "text": "x" * 700} for i in range(17)]
    request = SimpleNamespace(query_params={}, headers={})
    snapshot = {"id": "one", "eventStart": 50, "eventCount": 66, "events": events[:16]}
    first = json.loads(transcript_response(request, snapshot, compact=True).body)
    request.query_params.update(relayTail=first["tailRevision"], relayEvents=f"50:16:{first['eventsRevision']}")
    snapshot.update(eventStart=51, eventCount=67, events=events[1:])
    store = SimpleNamespace(read_transcript_page=lambda *a, **kw: (51, events[1:]))
    for result in [json.loads(transcript_response(request, snapshot, compact=True).body),
                   compact_mutation_snapshot(store, snapshot, request)]:
        assert result["eventReuse"] == first["tailRevision"]
        assert result["events"] == [events[1], events[-1]]
    events[5]["text"] = "corrected"
    assert compact_mutation_snapshot(store, snapshot, request)["events"] == events[1:]


def test_thread_goal_previews_keep_search_and_detail(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    goal = "界" * 32768 + " Search beyond the preview"
    thread = client.post("/api/v1/threads", json={"taskGoal": goal}).json()
    path = "/api/v1/threads?view=summary&limit=20&include=activity"
    full = client.get(path)
    assert full.json()["sessions"][0]["taskGoal"] == goal
    preview = client.get(path + "&relayPreview=1", headers={"If-None-Match": full.headers["etag"]})
    row = preview.json()["sessions"][0]
    assert row["taskGoal"] == goal[:512] and row["taskGoalTruncated"]
    assert len(preview.content) < 4096
    assert client.get(f"/api/v1/threads/{thread['id']}").json()["taskGoal"] == goal
    lookup = "/api/v1/threads/summary-lookup"
    body = {"ids": [thread["id"]]}
    assert client.post(lookup, json=body).json()["sessions"] == [row]
    assert client.post(lookup, json={**body, "query": "BEYOND"}).json() == body
    assert client.post(lookup, json={**body, "query": "missing"}).json() == {"ids": []}
    assert client.post(lookup, json={"ids": [thread["id"]] * 51}).status_code == 400
    stranger = TestClient(client.app)
    assert stranger.post(lookup, json=body).status_code == 401
    client.app.state.auth_store.create_account("other", "kestrel-vault-7720", email="other@example.com")
    stranger.post("/api/v1/auth/login", json={"username": "other", "password": "kestrel-vault-7720"}).raise_for_status()
    assert stranger.post(lookup, json=body).json()["sessions"] == []
    assert stranger.post(lookup, json={**body, "query": "beyond"}).json()["ids"] == []
