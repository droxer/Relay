"""Work bounds for database-backed control-plane paths."""

import asyncio
import json
import threading
from types import SimpleNamespace
import pytest

from relay.api.threads.projections import session_brief_item
from relay.persistence.session.store import DatabaseSessionStore
from relay.persistence.events import relay_event
from relay.persistence.task.store import DatabaseTaskStore
from relay.execution.lifecycle import ExecutionLifecycleService
from relay.tasks.scheduler import TaskScheduler
from sqlalchemy import event


def capture_sql(store):
    statements = []
    event.listen(
        store.engine,
        "before_cursor_execute",
        lambda conn, cursor, statement, parameters, context, many: (
            # SQLite transactions open with an explicit BEGIN IMMEDIATE; only
            # the queries themselves are under test.
            None if statement.startswith("BEGIN") else statements.append(statement)
        ),
    )
    return statements


def test_warm_idle_command_checks_skip_runtime_inventory(tmp_path):
    from relay.core.ids import new_database_id
    from relay.daemon_registry.registry import DaemonNodeRegistry
    from store_fixtures import make_daemon_store, make_session_store

    daemon_store = make_daemon_store(tmp_path)
    registry = DaemonNodeRegistry(make_session_store(tmp_path), daemon_store)
    node_id = new_database_id()
    registry.register({
        "sandboxId": node_id, "token": "secret", "protocolVersion": 2,
        "supportedAgents": ["codex"], "capabilities": ["durable-reports"],
    })
    assert registry.take_commands(node_id, "secret", renew_known_active=False, recover_delivery=True) == []
    statements = capture_sql(daemon_store)
    assert registry.take_commands(node_id, "secret", renew_known_active=False, recover_delivery=True) == []
    assert len([s for s in statements if s.startswith("SELECT")]) <= 4
    assert all("daemon_node_agents" not in statement for statement in statements)

    other = DaemonNodeRegistry(registry.store, daemon_store)
    _, new_token = other.reissue_node_token(node_id)
    with pytest.raises(PermissionError):
        registry.take_commands(node_id, "secret", renew_known_active=False, recover_delivery=True)
    assert registry.take_commands(node_id, new_token, renew_known_active=False, recover_delivery=True) == []


def test_full_task_list_batches_histories_and_filters_before_limit(tmp_path):
    store = DatabaseTaskStore(f"sqlite:///{tmp_path}/tasks.db", create_schema=True)
    for i in range(12):
        store.create_task(
            {"title": str(i), "ownerUserId": "alice" if i < 6 else "bob"}
        )
    statements = capture_sql(store)
    tasks = store.list_tasks(user_id="alice", limit=3)
    assert len(tasks) == 3
    assert all(t["ownerUserId"] == "alice" and t["events"] for t in tasks)
    assert len([s for s in statements if s.startswith("SELECT")]) <= 2
    assert "LIMIT" in statements[0]


def test_automation_directory_applies_page_in_database(tmp_path):
    from datetime import UTC, datetime

    from relay.core.automation_listing import AutomationListRequest
    from store_fixtures import make_task_store
    from user_ids import user_id

    owner = user_id("alice")
    store = make_task_store(tmp_path)
    for index in range(36):
        store.create_task({"title": f"Automation {index:02}", "ownerUserId": owner, "isRoutine": True})
    statements = capture_sql(store)
    tasks, metadata = store.automation_page(AutomationListRequest(owner, datetime.now(UTC), page=2, sort="title"))
    assert metadata["page"] == {"page": 2, "total": 36}
    assert [task["title"] for task in tasks] == [f"Automation {index:02}" for index in range(25, 36)]
    assert any("LIMIT" in statement and "OFFSET" in statement for statement in statements)
    assert not any("routineTriggers" in statement and "ORDER BY" in statement and "LIMIT" not in statement
                   for statement in statements)


def test_task_append_updates_projection_without_replaying_history(
    tmp_path, monkeypatch
):
    store = DatabaseTaskStore(f"sqlite:///{tmp_path}/tasks.db", create_schema=True)
    task = store.create_task({"title": "History"})
    for i in range(30):
        store.record_activity(task["id"], str(i))

    def no_replay(*args, **kwargs):
        raise AssertionError("append replayed full history")

    for module in ("writes", "reads", "routines"):
        monkeypatch.setattr(
            f"relay.persistence.task.{module}.materialize_task_events", no_replay
        )
    updated = store.record_activity(task["id"], "latest")
    assert len(updated["activity"]) == 31
    assert updated["activity"][-1]["message"] == "latest"


def test_dispatch_candidate_page_limits_sql(tmp_path):
    store = DatabaseTaskStore(f"sqlite:///{tmp_path}/tasks.db", create_schema=True)
    for i in range(8):
        task = store.create_task({"title": str(i)})
        store.assign_task(task["id"], "codex")
    statements = capture_sql(store)
    tasks = store.list_dispatchable_tasks(limit=2)
    assert len(tasks) == 2
    assert "LIMIT" in statements[-1]


def test_thread_summary_does_not_transfer_completed_run_logs(tmp_path):
    store = DatabaseSessionStore(
        f"sqlite:///{tmp_path}/sessions.db", create_schema=True
    )
    session = store.create_session({"taskGoal": "Summary", "workspacePath": "/work"})
    store.append_event(
        session["id"],
        relay_event("agent.started", session["id"], {"runId": "run", "agent": "codex"}),
    )
    store.append_event(
        session["id"],
        relay_event(
            "agent.completed",
            session["id"],
            {
                "runId": "run",
                "agent": "codex",
                "status": "completed",
                "exitCode": 0,
                "agentLog": "x" * 100000,
            },
        ),
    )
    statements = capture_sql(store)
    summary = store.list_session_summaries()[0]
    assert len(json.dumps(summary)) < 5000
    assert summary["runCount"] == 1
    assert session_brief_item(summary)["hasCompletedRun"] is True
    assert "agentRuns" not in session_brief_item(summary)
    assert "SELECT sessions.snapshot," not in statements[0]


def test_execution_annotations_batch_commands_and_scope_sessions():
    seen = []

    class Store:
        def list_execution_requests(self, *, session_ids=None):
            assert session_ids == {"s1", "s2"}
            return [
                {"sessionId": s, "currentCommandId": s, "nodeId": f"node-{s}", "status": "running"}
                for s in session_ids
            ]

        def list_active_runs(self, *, session_ids=None):
            assert session_ids == {"s1", "s2"}
            return []

        def get_execution_commands(self, ids):
            seen.append(ids)
            return {i: {"status": "queued"} for i in ids}

        def get_command(self, command_id):
            raise AssertionError("N+1 command lookup")

        def get_node(self, node_id):
            raise AssertionError("N+1 Computer lookup")

        def get_node_liveness(self, node_ids):
            seen.append(node_ids)
            return {"node-s1": {"status": "stopped"}}

    registry = SimpleNamespace(daemon_store=Store(), _liveness=lambda node: {"online": node["status"] != "stopped"})
    service = ExecutionLifecycleService(registry, None)
    rows = service.annotate([{"id": "s1"}, {"id": "s2"}])
    assert [row["execution"]["computerOnline"] for row in rows] == [False, None]
    assert seen == [{"s1", "s2"}, {"node-s1", "node-s2"}]


def test_scheduler_database_phase_runs_off_event_loop(monkeypatch):
    scheduler = TaskScheduler(task_store=None, registry=None, backend=None)

    async def run():
        loop_thread = threading.get_ident()

        def tick(now):
            assert threading.get_ident() != loop_thread
            return 0

        monkeypatch.setattr(scheduler, "automations", SimpleNamespace(tick=tick))
        monkeypatch.setattr(scheduler, "_dispatchable_tasks", lambda: [])
        await scheduler.tick()

    asyncio.run(run())


def test_artifact_index_deduplicates_before_sql_limit(tmp_path):
    store = DatabaseSessionStore(
        f"sqlite:///{tmp_path}/sessions.db", create_schema=True
    )
    for owner in ("alice", "bob"):
        session = store.create_session(
            {"taskGoal": owner, "workspacePath": "/work", "ownerUserId": owner}
        )
        for i, name in enumerate(("old.txt", "same.txt", "same.txt")):
            artifact = {
                "id": f"{owner}-{i}",
                "kind": "workspace_file",
                "title": name,
                "workspaceRelativePath": name,
                "createdAt": f"2026-09-17T00:00:0{i}.000Z",
            }
            store.append_event(
                session["id"],
                relay_event("artifact.created", session["id"], {"artifact": artifact}),
            )
    statements = capture_sql(store)
    artifacts = store.list_artifact_summaries(
        owner_user_id="alice", workspace_path="/work", limit=2
    )
    assert [a["id"] for a in artifacts] == ["alice-2", "alice-0"]
    assert all(a["ownerUserId"] == "alice" for a in artifacts)
    assert len(statements) == 1 and "LIMIT" in statements[0]
    assert "session_events" not in statements[0]


def test_sync_api_reads_and_json_mutations_do_not_block_loop(tmp_path, monkeypatch):
    import httpx
    from relay.app import create_app

    app = create_app(str(tmp_path))

    async def run():
        loop_thread = threading.get_ident()

        def check_thread(*args):
            assert threading.get_ident() != loop_thread
            return False

        monkeypatch.setattr(app.state.auth_store, "has_accounts", check_thread)
        monkeypatch.setattr(app.state.auth_store, "authenticate", check_thread)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            assert (await client.get("/api/v1/auth/status")).status_code == 200
            assert (
                await client.post(
                    "/api/v1/auth/login", json={"username": "a", "password": "b"}
                )
            ).status_code == 401

    asyncio.run(run())


def test_background_task_writes_do_not_load_history(tmp_path, monkeypatch):
    from relay.persistence.task.rules import compact_task_writes

    store = DatabaseTaskStore(f"sqlite:///{tmp_path}/tasks.db", create_schema=True)
    task = store.create_task({"title": "History"})
    for i in range(20):
        store.record_activity(task["id"], str(i))

    def no_history(*args, **kwargs):
        raise AssertionError("background write loaded history")

    monkeypatch.setattr(store, "_events_for_task", no_history)
    monkeypatch.setattr(store, "_hydrate_task", no_history)
    with compact_task_writes():
        task = store.record_activity(task["id"], "latest")
        assert task["activityCount"] == 21
        with store.task_write_scope(task["id"]) as current:
            assert current["lastActivity"]["message"] == "latest"


def test_scheduler_pages_remain_complete_when_candidates_leave_queue(tmp_path):
    store = DatabaseTaskStore(f"sqlite:///{tmp_path}/tasks.db", create_schema=True)
    expected = set()
    for i in range(65):
        task = store.create_task(
            {
                "title": str(i),
                "priority": ("high", "normal", "low")[i % 3],
                **({"dueDate": "2026-09-17"} if i % 2 else {}),
            }
        )
        store.assign_task(task["id"], "codex")
        expected.add(task["id"])
    statements = capture_sql(store)
    scheduler = TaskScheduler(task_store=store, registry=None, backend=None)
    seen = []
    for candidate in scheduler._dispatchable_tasks():
        seen.append(candidate["id"])
        store.update_task(candidate["id"], {"status": "done"})
    assert set(seen) == expected and len(seen) == len(expected)
    queue_queries = [sql for sql in statements if sql.startswith("SELECT tasks.snapshot") and "ORDER BY" in sql]
    assert len(queue_queries) == 3
    assert all("LIMIT" in sql for sql in queue_queries)


def test_scheduler_bounds_capacity_wait_scan_and_resumes_at_next_candidate(tmp_path, monkeypatch):
    from relay.app import create_app
    from relay.tasks.dispatch_failure import record_dispatch_failure
    from relay.tasks.flow import WIP_WAIT_MESSAGE

    monkeypatch.setenv("RELAY_TASK_SCHEDULER_ENABLED", "1")
    monkeypatch.setenv("RELAY_TASK_WIP_LIMIT", "1")
    app = create_app(str(tmp_path), background_mode="external")
    store = app.state.task_store
    store.emit_automation_events = False
    scope = {"computerId": "queue-computer", "assignedAgent": "codex"}
    store.create_task({**scope, "title": "Active", "status": "running"})
    for index in range(125):
        task = store.create_task({**scope, "title": f"Waiting {index}", "status": "queued"})
        record_dispatch_failure(store, task, code="task_wip_limit", message=WIP_WAIT_MESSAGE)
    tick = app.state.task_scheduler.tick
    sql = capture_sql(store)
    first = asyncio.run(tick())
    assert first.dispatched == 0 and first.skipped == 100
    assert len([query for query in sql if query.startswith("SELECT")]) < 25
    sql.clear()
    second = asyncio.run(tick())
    assert second.dispatched == 0 and second.skipped == 25
    assert len([query for query in sql if query.startswith("SELECT")]) < 25


def test_scheduler_shutdown_waits_for_worker(tmp_path, monkeypatch):
    from threading import Event

    entered, release, finished = Event(), Event(), Event()
    scheduler = TaskScheduler(task_store=None, registry=None, backend=None)

    def tick(now):
        entered.set()
        assert release.wait(5)
        finished.set()
        return 0

    monkeypatch.setattr(scheduler, "automations", SimpleNamespace(tick=tick))
    monkeypatch.setattr(scheduler, "_dispatchable_tasks", lambda: [])

    async def run():
        scheduler.start()
        assert await asyncio.to_thread(entered.wait, 5)
        stopped = asyncio.create_task(scheduler.stop())
        await asyncio.sleep(0)
        assert not stopped.done()
        release.set()
        await stopped
        assert finished.is_set()

    asyncio.run(run())


def test_delivering_a_run_start_reads_only_thread_status(tmp_path, monkeypatch):
    from relay.core.ids import new_database_id
    from relay.daemon_registry.registry import DaemonNodeRegistry
    from store_fixtures import make_daemon_store, make_session_store

    sessions = make_session_store(tmp_path)
    daemons = make_daemon_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, daemons)
    node_id = new_database_id()
    registry.register({"sandboxId": node_id, "token": "secret", "protocolVersion": 2,
                       "supportedAgents": ["codex"]})
    thread_id = sessions.create_session({"workspacePath": "/workspace", "taskGoal": "Review"})["id"]
    command = {"id": new_database_id(), "type": "run.start", "sessionId": thread_id,
               "runId": new_database_id(), "agent": "codex", "taskGoal": "Review"}
    request = daemons.create_run_request({"nodeId": node_id, "sessionId": thread_id,
                                         "currentCommandId": command["id"], "taskGoal": "Review",
                                         "assignments": [{"agent": "codex"}]})
    daemons.enqueue_command(node_id, {**command, "_runRequestId": request["id"]})

    def unexpected_reap(*args, **kwargs):
        raise AssertionError("Command polling must leave global recovery to the lifecycle worker")

    monkeypatch.setattr(registry, "reap_stale_runs", unexpected_reap)
    statements = capture_sql(sessions)
    assert registry.take_commands(node_id, "secret", limit=1)[0]["id"] == command["id"]
    thread_reads = [sql for sql in statements if sql.startswith("SELECT sessions.") or "FROM session_events" in sql]
    assert thread_reads
    assert all("session_events" not in sql and "sessions.snapshot" not in sql for sql in thread_reads)


def test_notification_watcher_batches_offline_transport_reads(tmp_path):
    from datetime import UTC, datetime, timedelta

    from relay.core.computer_identity import computer_id
    from relay.core.daemon_capabilities import DAEMON_NODE_CAPABILITIES
    from relay.core.ids import new_database_id
    from relay.daemon_registry.registry import DaemonNodeRegistry
    from relay.notifications.watcher import ComputerNotificationWatcher
    from relay.persistence.notification.store import DatabaseNotificationStore
    from sqlalchemy import update
    from store_fixtures import make_auth_store, make_daemon_store, make_session_store

    sessions = make_session_store(tmp_path)
    daemons = make_daemon_store(tmp_path)
    auth = make_auth_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, daemons)
    notifications = DatabaseNotificationStore(str(daemons.engine.url))
    owner = auth.ensure_user("watcher")["id"]
    for index in range(12):
        node = registry.register({"sandboxId": new_database_id(), "token": "secret", "protocolVersion": 2,
                                  "userId": owner, "supportedAgents": ["codex"],
                                  "capabilities": sorted(DAEMON_NODE_CAPABILITIES)})
        if index:
            daemons.save_transport_status(computer_id(node), {"state": "retrying", "causes": ["communication"]})
    with daemons.engine.begin() as conn:
        conn.execute(update(daemons.nodes).values(last_seen_at=datetime.now(UTC) - timedelta(minutes=2)))
    registry = DaemonNodeRegistry(sessions, daemons)
    watcher = ComputerNotificationWatcher(registry, auth, notifications)
    watcher.tick()
    [incident] = notifications.list_for_user(owner)["notifications"]
    assert incident["data"]["causes"] == ["communication"]
    statements = capture_sql(daemons)

    watcher.tick()

    assert sum("FROM daemon_transport_state" in statement for statement in statements) == 1
    assert all("daemon_node_agents" not in statement and "daemon_commands" not in statement
               and "daemon_runs" not in statement for statement in statements)
    assert notifications.list_for_user(owner)["notifications"] == [incident]


def test_delivery_projections_use_exact_thread_events(tmp_path, monkeypatch):
    from relay.daemon_registry.registry import DaemonNodeRegistry
    from store_fixtures import make_daemon_store, make_session_store

    sessions = make_session_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, make_daemon_store(tmp_path))
    thread_id = sessions.create_session({"workspacePath": "/workspace", "taskGoal": "Review"})["id"]
    command = {
        "sessionId": thread_id, "runId": "run", "assignmentId": "assignment", "agent": "codex",
        "reportExecutionStarted": True, "delivery": {"roundId": "round"},
        "_skillsSkipped": [{"skillId": "skill", "slug": "test-skill", "reason": "unavailable"}],
    }

    def unexpected_hydration(*args, **kwargs):
        raise AssertionError("Recording delivery must not read the Thread history")

    with monkeypatch.context() as patch:
        patch.setattr(sessions, "get_session", unexpected_hydration)
        for _ in range(2):
            registry._record_handoff_delivery(command, "started")
            registry._record_skipped_skills(command, [])
    events = sessions.get_session(thread_id)["events"]
    ids = [event["id"] for event in events]
    assert ids.count("delivery_run_started") == ids.count("skills_skipped_run") == 1


def test_thread_execution_reads_exclude_prompts_and_terminal_payloads(tmp_path):
    from relay.core.ids import new_database_id
    from relay.daemon_registry.registry import DaemonNodeRegistry
    from store_fixtures import make_daemon_store, make_session_store

    sessions = make_session_store(tmp_path)
    store = make_daemon_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, store)
    node = new_database_id()
    registry.register({"sandboxId": node, "token": "secret", "protocolVersion": 2, "supportedAgents": ["codex"]})
    thread = sessions.create_session({"workspacePath": "/workspace", "taskGoal": "Review"})
    large = "x" * 200_000
    command = {"id": new_database_id(), "type": "run.start", "sessionId": thread["id"], "agent": "codex",
               "runId": new_database_id(), "_permissionMode": "yolo", "reportRuntimeStartup": True,
               "taskGoal": large, "_terminalEvent": {"text": large}}
    store.create_run_request({"nodeId": node, "sessionId": thread["id"], "currentCommandId": command["id"],
                              "taskGoal": large, "assignments": [{"agent": "codex", "brief": large}],
                              "state": {"_relay_recovery_required": True, "_relay_recovery_reason": "missing_terminal_evidence",
                                        "_relay_terminal_event": {"text": large}}})
    store.enqueue_command(node, command)
    requests = store.list_execution_requests(session_ids={thread["id"]})
    commands = store.get_execution_commands({command["id"]})
    assert len(json.dumps([requests, commands])) < 2048
    assert commands[command["id"]]["command"]["runId"] == command["runId"]
    assert commands[command["id"]]["command"]["_terminalEvent"] == {}
    service = ExecutionLifecycleService(registry, None)
    assert service.annotate([thread])[0]["execution"] == service.status(thread)
    assert service.status(thread)["blockingReason"] == "finalization_failed"
