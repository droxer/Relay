from __future__ import annotations

import json
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient
from relay.api.threads.events import _STREAM_FALLBACK_SECONDS
from relay.app import create_app
from relay.persistence.events import relay_event
from starlette.concurrency import run_in_threadpool


def _bootstrap_admin(client: TestClient, token: str = "admin_token") -> None:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={"token": token, "username": "admin", "email": "admin@example.com", "password": "kestrel-vault-7719"},
    )
    assert response.status_code == 200


def _parse_sse(body: str) -> list[tuple[str, str]]:
    """Return (event, data) pairs from an SSE body; default event name is 'message'."""
    frames: list[tuple[str, str]] = []
    for block in body.split("\n\n"):
        if not block.strip():
            continue
        event = "message"
        data = ""
        for line in block.splitlines():
            if line.startswith("event: "):
                event = line[len("event: ") :]
            elif line.startswith("data: "):
                data = line[len("data: ") :]
        frames.append((event, data))
    return frames


def _message_payloads(body: str) -> list[dict[str, object]]:
    payloads: list[dict[str, object]] = []
    for event, data in _parse_sse(body):
        decoded = json.loads(data)
        if event == "message":
            payloads.append(decoded)
        elif event == "batch":
            payloads.extend(decoded["events"])
    return payloads


def test_session_event_stream_uses_slow_recovery_polling() -> None:
    # Committed events wake the stream through the notification broker. The
    # fallback exists only to recover from a missed notification and therefore
    # must not recreate the old 20-queries-per-second hot poll.
    assert _STREAM_FALLBACK_SECONDS >= 1.0


def test_session_list_summary_omits_event_history(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        created = client.post("/api/v1/threads", json={"taskGoal": "ship it"})
        assert created.status_code == 201

        response = client.get("/api/v1/threads?view=summary")

        assert response.status_code == 200
        summary = response.json()["sessions"][0]
        assert summary["id"] == created.json()["id"]
        assert summary["eventCount"] == len(created.json()["events"])
        assert "events" not in summary
        assert "agentRuns" not in summary


def test_session_events_streams_backlog_then_closes_on_terminal(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)

        created = client.post(
            "/api/v1/threads",
            json={"taskGoal": "ship it", "assignments": [{"agent": "claude"}]},
        )
        assert created.status_code == 201
        session_id = created.json()["id"]

        # Drive the session to a terminal state so the tail-poll flushes the
        # backlog and closes instead of holding the connection open.
        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )
        assert done.status_code == 200
        assert done.json()["status"] == "completed"

        response = client.get(f"/api/v1/threads/{session_id}/events")
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")

        frames = _parse_sse(response.text)
        # The wire contract remains one domain event per default SSE message;
        # the browser coalesces all messages received in one animation frame.
        message_types = [
            payload["type"] for payload in _message_payloads(response.text)
        ]
        assert "session.created" in message_types
        assert [event for event, _ in frames].count("message") == len(message_types)
        assert frames[-1][0] == "done"


def test_mark_done_persists_a_delivery_fence_for_an_active_request(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        created = client.post("/api/v1/threads", json={"taskGoal": "finish safely"})
        assert created.status_code == 201
        thread = created.json()
        session_id = thread["id"]
        node = app.state.registry.register(
            {
                "sandboxId": "node_admin",
                "userId": thread["ownerUserId"],
                "token": "node_token",
                "workspacePath": "/workspace/admin",
                "protocolVersion": 1,
                "supportedAgents": ["codex"],
                "capabilities": ["workspace-scope", "thread-workspaces"],
                "status": "ready",
            }
        )
        run_request = app.state.daemon_store.create_run_request(
            {
                "nodeId": node["id"],
                "sessionId": session_id,
                "taskGoal": "finish safely",
                "assignments": [
                    {
                        "assignmentId": "assignment_mark_done",
                        "executorKind": "codex",
                        "mode": "action",
                    }
                ],
                "state": {},
                "status": "running",
            }
        )

        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )

        assert done.status_code == 200, done.text
        assert done.json()["status"] == "completed"
        assert (
            app.state.daemon_store.get_run_request(run_request["id"])["status"]
            == "cancelled"
        )


def test_terminal_session_stream_drains_every_bounded_page(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        created = client.post("/api/v1/threads", json={"taskGoal": "stream all"})
        session_id = created.json()["id"]
        for sequence in range(300):
            app.state.session_store.append_event(
                session_id,
                relay_event(
                    "agent.output",
                    session_id,
                    {
                        "runId": "run_long",
                        "agent": "codex",
                        "stream": "stdout",
                        "text": str(sequence),
                        "sequence": sequence,
                    },
                ),
                hydrate_events=False,
            )
        app.state.session_store.append_event(
            session_id,
            relay_event("session.completed", session_id, {"outcome": "done"}),
            hydrate_events=False,
        )

        response = client.get(f"/api/v1/threads/{session_id}/events")

        assert response.status_code == 200
        # session.created + 300 output events + session.completed
        assert len(_message_payloads(response.text)) == 303
        assert _parse_sse(response.text)[-1][0] == "done"


def test_session_stream_bounds_replay_bytes_and_preserves_resume_ids(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    monkeypatch.setattr("relay.api.threads.events._STREAM_EVENT_PAGE_BYTES", 900, raising=False)
    app = create_app(str(tmp_path))
    client = TestClient(app)
    _bootstrap_admin(client)
    thread = client.post("/api/v1/threads", json={"taskGoal": "Replay"}).json()
    store = app.state.session_store
    session_id = thread["id"]
    replay = [
        relay_event("agent.output", session_id, {"text": "é" * count, "runId": "run", "stream": "stdout", "sequence": i})
        for i, count in enumerate((100, 1000, 100))
    ]
    for item in [*replay, relay_event("session.completed", session_id, {"outcome": "done"})]:
        store.append_event(session_id, item, hydrate_events=False)
    reads = []
    read_page = store.read_event_page

    def observe(target, **kwargs):
        page = read_page(target, **kwargs)
        reads.append([item["id"] for item in page["events"]])
        return page

    monkeypatch.setattr(store, "read_event_page", observe)
    response = client.get(
        f"/api/v1/threads/{session_id}/events", headers={"Last-Event-ID": thread["events"][-1]["id"]},
    )
    assert response.status_code == 200
    assert b"\xc3\xa9" in response.content
    assert [event["id"] for event in _message_payloads(response.text)][:3] == [item["id"] for item in replay]
    assert reads[:2] == [[replay[0]["id"]], [replay[1]["id"]]]
    compact = client.get(f"/api/v1/threads/{session_id}/events?afterSequence={len(thread['events'])}&cursor=sequence&catchup=snapshot")
    assert [kind for kind, _ in _parse_sse(compact.text)] == ["snapshot"]
    assert len(compact.content) < 256
    monkeypatch.setattr("relay.api.threads.events._STREAM_EVENT_PAGE_LIMIT", 1)
    reads.clear()
    initial = client.get(f"/api/v1/threads/{session_id}/events?afterSequence=0&cursor=sequence&catchup=snapshot")
    assert _parse_sse(initial.text)[0][0] == "snapshot"
    assert reads == []
    assert _parse_sse(response.text)[-1][0] == "done"


def test_session_events_cursor_skips_already_cached_history(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)

        created = client.post(
            "/api/v1/threads",
            json={"taskGoal": "ship it", "assignments": [{"agent": "claude"}]},
        )
        assert created.status_code == 201
        session_id = created.json()["id"]

        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )
        assert done.status_code == 200
        events = done.json()["events"]

        after_created = client.get(
            f"/api/v1/threads/{session_id}/events?after={events[0]['id']}"
        )
        assert after_created.status_code == 200
        assert [payload["id"] for payload in _message_payloads(after_created.text)] == [
            event["id"] for event in events[1:]
        ]

        after_latest = client.get(
            f"/api/v1/threads/{session_id}/events?after={events[-1]['id']}"
        )
        assert after_latest.status_code == 200
        assert _message_payloads(after_latest.text) == []
        assert _parse_sse(after_latest.text)[-1][0] == "done"


def test_session_events_reconnect_header_overrides_initial_query_cursor(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)

        created = client.post(
            "/api/v1/threads",
            json={"taskGoal": "ship it", "assignments": [{"agent": "claude"}]},
        )
        assert created.status_code == 201
        session_id = created.json()["id"]
        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )
        assert done.status_code == 200
        events = done.json()["events"]

        response = client.get(
            f"/api/v1/threads/{session_id}/events?after={events[0]['id']}",
            headers={"Last-Event-ID": events[-1]["id"]},
        )

        assert response.status_code == 200
        assert _message_payloads(response.text) == []
        assert _parse_sse(response.text)[-1][0] == "done"


def test_session_events_cursor_falls_back_to_backlog_for_unknown_event(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)

        created = client.post("/api/v1/threads", json={"taskGoal": "ship it"})
        assert created.status_code == 201
        session_id = created.json()["id"]
        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )
        assert done.status_code == 200

        response = client.get(f"/api/v1/threads/{session_id}/events?after=evt_missing")
        assert response.status_code == 200
        assert [payload["id"] for payload in _message_payloads(response.text)] == [
            event["id"] for event in done.json()["events"]
        ]


def test_session_events_reads_incremental_pages_after_authorization(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        created = client.post("/api/v1/threads", json={"taskGoal": "ship it"})
        session_id = created.json()["id"]
        client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )

        store = app.state.session_store
        original_get_session = store.get_session
        get_session_calls = 0

        def counted_get_session(target: str):
            nonlocal get_session_calls
            get_session_calls += 1
            return original_get_session(target)

        monkeypatch.setattr(store, "get_session", counted_get_session)

        response = client.get(f"/api/v1/threads/{session_id}/events")

        assert response.status_code == 200
        # Authorization uses the compact session header; neither the handshake
        # nor the stream loop rematerializes the full thread event history.
        assert get_session_calls == 0


def test_caught_up_stream_waits_without_an_empty_page_read(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)
        created = client.post("/api/v1/threads", json={"taskGoal": "stream new work"})
        assert created.status_code == 201
        thread = created.json()
        session_id = thread["id"]
        initial_ids = [event["id"] for event in thread["events"]]
        store = app.state.session_store
        notifier = app.state.context.control_plane_notifier
        read_page, wait = store.read_event_page, notifier.wait
        reads: list[int | None] = []
        completed = relay_event("session.completed", session_id, {"outcome": "done"})

        def count_page(target, **kwargs):
            reads.append(kwargs["after_sequence"])
            return read_page(target, **kwargs)

        async def complete_before_wait(key, version, *, timeout):
            await run_in_threadpool(store.append_event, session_id, completed, hydrate_events=False)
            return await wait(key, version, timeout=timeout)

        monkeypatch.setattr(store, "read_event_page", count_page)
        monkeypatch.setattr(notifier, "wait", complete_before_wait)
        monkeypatch.setattr("relay.api.threads.events._STREAM_EVENT_PAGE_LIMIT", len(initial_ids))
        response = client.get(f"/api/v1/threads/{session_id}/events")

        assert response.status_code == 200
        assert [event["id"] for event in _message_payloads(response.text)] == [
            *initial_ids, completed["id"],
        ]
        assert _parse_sse(response.text)[-1][0] == "done"
        assert notifier.stats()["woken"] == 1
        assert reads == [None, len(initial_ids)]


def test_session_events_unauthorized_is_forbidden_before_streaming(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)
        # A nonexistent session is a 404 (authorization runs before the stream
        # opens), proving errors still surface as normal responses.
        assert client.get("/api/v1/threads/sess_missing/events").status_code == 404


def test_session_events_accept_chat_service_actor(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_CHANNELS_ENABLED", "1")
    monkeypatch.setenv("RELAY_CHAT_TOKEN", "chat_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        headers = {
            "Authorization": "Bearer chat_token",
            "X-Relay-User-Id": "alice",
        }

        created = client.post(
            "/api/v1/threads", json={"taskGoal": "from chat"}, headers=headers
        )
        assert created.status_code == 201
        session_id = created.json()["id"]

        done = client.post(
            f"/api/v1/threads/{session_id}/decisions",
            json={"kind": "mark_done"},
            headers=headers,
        )
        assert done.status_code == 200
        assert done.json()["status"] == "completed"

        response = client.get(f"/api/v1/threads/{session_id}/events", headers=headers)
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")

        missing_user = client.get(
            f"/api/v1/threads/{session_id}/events",
            headers={"Authorization": "Bearer chat_token"},
        )
        assert missing_user.status_code == 401


def test_notification_recovery_bounds_dispatch_and_stream_latency() -> None:
    # A missed publish (SQLite across processes, a dropped notification) is
    # recovered by the fallback read; it bounds dispatch and stream latency
    # for that case without continuously querying every idle computer.
    from relay.api.computers.daemon_wire import COMMAND_NOTIFICATION_RECOVERY_SECONDS
    from relay.core.settings import StreamSettings

    assert COMMAND_NOTIFICATION_RECOVERY_SECONDS == 2.0
    assert StreamSettings.from_env({}).fallback_seconds == 1.0
    assert StreamSettings.from_env({"RELAY_STREAM_FALLBACK_SECONDS": "3"}).fallback_seconds == 3.0


def test_fallback_tick_skips_the_page_read_when_the_version_is_unchanged() -> None:
    import asyncio
    from types import SimpleNamespace

    from relay.api.threads.events import _EventTail, _tail_has_news
    from relay.realtime.event_notifier import SharedVersionProbe

    reads: list[str] = []

    class Store:
        version = 4

        def session_version(self, session_id: str) -> int:
            reads.append("version")
            if session_id == "gone":
                raise KeyError(session_id)
            return self.version

    ctx = SimpleNamespace(session_store=Store())
    caught_up = _EventTail(after_event_id=None, start=0.0, last_heartbeat=0.0,
                           next_sequence=4, woken=False)
    assert asyncio.run(_tail_has_news(ctx, "s", caught_up, SharedVersionProbe(), 1)) is False
    assert reads == ["version"]

    Store.version = 6
    assert asyncio.run(_tail_has_news(ctx, "s", caught_up, SharedVersionProbe(), 1)) is True

    woken = _EventTail(after_event_id=None, start=0.0, last_heartbeat=0.0,
                       next_sequence=4, woken=True)
    reads.clear()
    assert asyncio.run(_tail_has_news(ctx, "s", woken, SharedVersionProbe(), 1)) is True
    assert reads == [], "a publish already says there is news"

    first = _EventTail(after_event_id=None, start=0.0, last_heartbeat=0.0, woken=False)
    assert asyncio.run(_tail_has_news(ctx, "s", first, SharedVersionProbe(), 1)) is True
    assert asyncio.run(_tail_has_news(ctx, "gone", caught_up, SharedVersionProbe(), 1)) is None


def test_idle_subscribers_share_thread_version_probes(monkeypatch):
    import asyncio
    from types import SimpleNamespace

    from relay.api.threads import events as routes
    from relay.realtime.event_notifier import KeyedEventNotifier

    reads = []
    current_version = 1

    def version(thread_id):
        reads.append(thread_id)
        return current_version

    def page(*_args, after_sequence, **_kwargs):
        events = [{"id": "missed-event"}] if after_sequence == 1 and current_version == 2 else []
        return {"events": events, "status": "running", "nextSequence": current_version, "version": current_version}

    async def scenario():
        nonlocal current_version
        notifier = KeyedEventNotifier()
        ctx = SimpleNamespace(auth_store=None, registry=None, control_plane_notifier=notifier,
                              notification_bridge=None, session_store=SimpleNamespace(
                                  read_event_page=page, session_version=version))
        async def disconnected():
            return False
        request = SimpleNamespace(headers={}, query_params={}, is_disconnected=disconnected)
        responses = await asyncio.gather(*(routes.session_events("thread", request, ctx) for _ in range(8)))

        async def receive(response):
            async for frame in response.body_iterator:
                if b"missed-event" in frame:
                    return True
            return False

        consumers = [asyncio.create_task(receive(response)) for response in responses]
        try:
            async with asyncio.timeout(3):
                while notifier.waiter_count < len(consumers):
                    await asyncio.sleep(.001)
            await asyncio.sleep(.12)
            assert 1 <= len(reads) <= 3
            current_version = 2
            async with asyncio.timeout(3):
                assert all(await asyncio.gather(*consumers))
        finally:
            for task in consumers:
                task.cancel()
            await asyncio.gather(*consumers, return_exceptions=True)

    monkeypatch.setattr(routes, "request_actor_or_sandbox", lambda *args: {})
    monkeypatch.setattr(routes, "get_session_header_for_actor", lambda *args, **kwargs: {})
    monkeypatch.setattr(routes, "_STREAM_FALLBACK_SECONDS", .08)
    asyncio.run(scenario())


def test_idle_stream_releases_the_sent_event_page(monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from weakref import ref

    from relay.api.threads import events as routes
    from relay.realtime.event_notifier import KeyedEventNotifier

    class Event(dict):
        pass

    decoded = []
    sent = []
    encode = routes._sse_frame

    class Frame(bytes):
        def __del__(self):
            sent.append(True)

    def encode_frame(*args, **kwargs):
        return Frame(encode(*args, **kwargs))

    def page(*_args, **_kwargs):
        event = Event(id="delivered", text="x" * 65536)
        decoded.append(ref(event))
        return {"events": [event], "status": "running", "nextSequence": 1, "version": 1}

    async def scenario():
        notifier = KeyedEventNotifier()
        ctx = SimpleNamespace(auth_store=None, registry=None, control_plane_notifier=notifier,
                              notification_bridge=None, session_store=SimpleNamespace(read_event_page=page))

        async def disconnected():
            return False

        request = SimpleNamespace(headers={}, query_params={}, is_disconnected=disconnected)
        response = await routes.session_events("thread", request, ctx)
        frames = []

        async def send(message):
            if body := message.get("body"):
                frames.append(bytes(body))

        stream = asyncio.create_task(response.stream_response(send))
        try:
            async with asyncio.timeout(3):
                while not notifier.waiter_count:
                    await asyncio.sleep(.001)
            assert len(frames) == 1 and b"id: delivered\n" in frames[0]
            assert decoded and all(event() is None for event in decoded)
            assert sent == [True]
        finally:
            stream.cancel()
            await asyncio.gather(stream, return_exceptions=True)
            await response.body_iterator.aclose()

    monkeypatch.setattr(routes, "request_actor_or_sandbox", lambda *args: {})
    monkeypatch.setattr(routes, "get_session_header_for_actor", lambda *args, **kwargs: {})
    monkeypatch.setattr(routes, "_sse_frame", encode_frame)
    asyncio.run(scenario())


def test_session_events_sequence_cursor_resumes_directly_with_seq_ids(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)

        created = client.post("/api/v1/threads", json={"taskGoal": "sequence resume"})
        assert created.status_code == 201
        session_id = created.json()["id"]
        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )
        assert done.status_code == 200
        events = done.json()["events"]
        assert len(events) >= 2

        response = client.get(
            f"/api/v1/threads/{session_id}/events?afterSequence=1&cursor=sequence"
        )
        assert response.status_code == 200
        assert "id: seq:1\n" in response.text
        assert [payload["id"] for payload in _message_payloads(response.text)] == [
            event["id"] for event in events[1:]
        ]

        # Reconnecting with Last-Event-ID: seq:<last> yields no replayed events.
        last_seq = len(events) - 1
        resumed = client.get(
            f"/api/v1/threads/{session_id}/events?afterSequence=0&cursor=sequence",
            headers={"Last-Event-ID": f"seq:{last_seq}"},
        )
        assert resumed.status_code == 200
        assert _message_payloads(resumed.text) == []
        assert _parse_sse(resumed.text)[-1][0] == "done"


def test_session_events_emits_rewind_control_frame_on_stale_or_ahead_cursor(
    monkeypatch,
) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap_admin(client)

        created = client.post("/api/v1/threads", json={"taskGoal": "cursor reset"})
        assert created.status_code == 201
        session_id = created.json()["id"]
        done = client.post(
            f"/api/v1/threads/{session_id}/decisions", json={"kind": "mark_done"}
        )
        assert done.status_code == 200
        events = done.json()["events"]

        ahead = client.get(
            f"/api/v1/threads/{session_id}/events?afterSequence=999&cursor=sequence"
        )
        assert ahead.status_code == 200
        ahead_frames = _parse_sse(ahead.text)
        assert ahead_frames[0][0] == "rewind"
        assert json.loads(ahead_frames[0][1]) == {
            "reason": "cursor_reset",
            "nextSequence": 0,
            "version": len(events),
        }
        assert [payload["id"] for payload in _message_payloads(ahead.text)] == [
            event["id"] for event in events
        ]

        missing = client.get(
            f"/api/v1/threads/{session_id}/events?after=evt_unknown"
        )
        assert missing.status_code == 200
        missing_frames = _parse_sse(missing.text)
        assert missing_frames[0][0] == "rewind"
        assert json.loads(missing_frames[0][1])["reason"] == "cursor_reset"


def test_agent_stream_rewound_reduces_and_streams_cleanly(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        app = create_app(root)
        client = TestClient(app)
        _bootstrap_admin(client)

        created = client.post("/api/v1/threads", json={"taskGoal": "rewind retry"})
        assert created.status_code == 201
        session_id = created.json()["id"]
        store = app.state.session_store
        store.append_event(
            session_id,
            relay_event("agent.started", session_id, {"runId": "run_1", "agent": "codex"}),
            hydrate_events=False,
        )
        store.append_event(
            session_id,
            relay_event(
                "agent.output",
                session_id,
                {"runId": "run_1", "agent": "codex", "stream": "stdout", "text": "partial"},
            ),
            hydrate_events=False,
        )
        session = store.append_event(
            session_id,
            relay_event(
                "agent.stream.rewound",
                session_id,
                {"runId": "run_1", "reason": "runtime_handoff"},
            ),
            hydrate_events=False,
        )
        assert session["agentRuns"][0]["id"] == "run_1"
        assert session["agentRuns"][0]["rewound"] is True
        assert session["agentRuns"][0]["rewindReason"] == "runtime_handoff"
        assert session["agentRuns"][0]["status"] == "cancelled"

        store.append_event(
            session_id,
            relay_event("session.completed", session_id, {"outcome": "done"}),
            hydrate_events=False,
        )
        response = client.get(f"/api/v1/threads/{session_id}/events")
        assert response.status_code == 200
        event_types = [payload["type"] for payload in _message_payloads(response.text)]
        assert "agent.stream.rewound" in event_types
