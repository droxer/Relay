"""Independent workspaces must not queue behind runs that contend for one workspace."""
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from sqlalchemy import event, insert

from relay.core.ids import now_iso
from relay.core.workspace_scheduling import preferred_thread_id
from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.persistence.daemon.store import DatabaseDaemonStore
from relay.persistence.events import relay_event
from relay.persistence.session.store import DatabaseSessionStore
from relay.persistence.task.store import DatabaseTaskStore
from store_fixtures import make_daemon_store, make_session_store, overwrite_snapshot


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    url = f"sqlite:///{tmp_path}/state.db"
    sessions = DatabaseSessionStore(url, create_schema=True)
    tasks = DatabaseTaskStore(url, create_schema=True)
    daemon = DatabaseDaemonStore(url, create_schema=True)
    registry = DaemonNodeRegistry(sessions, daemon, task_store=tasks)
    payload = dict(sandboxId="node", userId="alice", token="token", workspacePath="/workspace",
                   protocolVersion=1, supportedAgents=["codex"],
                   capabilities=["workspace-scope", "thread-workspaces", "task-workspaces", "project-workspaces"],
                   status="ready", maxConcurrentRuns=3)
    registry.register(payload, "ui")
    monkeypatch.setattr(daemon, "claim_recovery_requests", lambda **kw: daemon.list_active_run_requests())
    return registry, payload


def terminal(command, kind="run.completed"):
    return dict(type=kind, commandId=command["id"], sessionId=command["sessionId"],
                runId=command["runId"], agent=command["agent"], leaseId=command["leaseId"], exitCode=0)


def start(registry, workspace, goal="work", *, layout="task"):
    return ServerDaemonNodeBackend(registry)._run_sync("node", {
        "taskGoal": goal, "assignments": [{"agent": "codex"}],
        "workspaceLayout": layout, "workspaceSubpath": f"{layout}s/{workspace}",
    })


def poll(registry):
    registry.reap_stale_runs()
    return registry.take_commands("node", "token", renew_known_active=False)


def finish(registry, command):
    registry.handle_event("node", terminal(command, "run.executing"), "token")
    registry.handle_event("node", terminal(command), "token")


def test_independent_workspace_starts_while_same_workspace_runs_wait(runtime):
    registry, _ = runtime
    a1 = start(registry, "a", "a1")
    [a1_command] = poll(registry)
    a2, a3 = start(registry, "a", "a2"), start(registry, "a", "a3")
    b1 = start(registry, "b", "b1")
    delivered = poll(registry)
    assert [c["sessionId"] for c in delivered] == [b1["id"]]
    assert {a2["id"], a3["id"]}.isdisjoint(c["sessionId"] for c in delivered)
    assert len(registry.daemon_store.list_active_runs()) == 2

    finish(registry, a1_command)
    [a2_command] = poll(registry)
    assert a2_command["sessionId"] == a2["id"]
    assert poll(registry) == []
    finish(registry, a2_command)
    [a3_command] = poll(registry)
    assert a3_command["sessionId"] == a3["id"]
    assert a1["id"] != a2["id"]


@pytest.mark.parametrize("capacity", [1, 3])
def test_current_thread_queue_precedes_already_waiting_workspace_runs(runtime, capacity):
    from relay.collaboration.queue import change_queue

    registry, payload = runtime
    registry.register({**payload, "maxConcurrentRuns": capacity}, "ui")
    current = start(registry, "a", "current")
    [command] = poll(registry)
    waiting = start(registry, "a", "next task")
    change_queue(registry.store, current["id"], "enqueue", message={"id": "q1", "text": "follow up"})
    finish(registry, command)
    # A daemon poll/recovery can beat the message queue's scheduler tick.
    assert poll(registry) == []
    assert registry.daemon_store.claim_run_request_dispatch(
        registry.daemon_store.active_run_request_for_session_any_node(waiting["id"])["id"],
        "other-replica", 60,
    ) is None

    continuation = ServerDaemonNodeBackend(registry)._run_sync("node", {
        "sessionId": current["id"], "taskGoal": "follow up",
        "assignments": [{"agent": "codex"}],
        "workspaceLayout": "task", "workspaceSubpath": "tasks/a",
    })
    assert continuation["id"] == current["id"]
    # Queue consumption must not remove priority from an admitted continuation.
    change_queue(registry.store, current["id"], "remove", message_id="q1")
    [follow_up] = poll(registry)
    assert follow_up["sessionId"] == current["id"]
    finish(registry, follow_up)
    [next_task] = poll(registry)
    assert next_task["sessionId"] == waiting["id"]


@pytest.mark.parametrize("queue_patch", [
    {"paused": True},
    {"messages": []},
])
def test_ineligible_queue_does_not_hold_workspace(runtime, queue_patch):
    from relay.persistence.events import relay_event

    registry, _ = runtime
    current = start(registry, "a")
    [command] = poll(registry)
    waiting = start(registry, "a")
    queue = {"messages": [{"id": "q1", "text": "later"}], "paused": False, **queue_patch}
    registry.store.append_event(current["id"], relay_event("session.queue", current["id"], {"queue": queue}))
    finish(registry, command)
    [next_task] = poll(registry)
    assert next_task["sessionId"] == waiting["id"]


def test_queue_priority_survives_registry_restart_and_leaves_other_workspaces_free(runtime):
    from relay.collaboration.queue import change_queue

    registry, payload = runtime
    current = start(registry, "a")
    [command] = poll(registry)
    waiting = start(registry, "a")
    change_queue(registry.store, current["id"], "enqueue", message={"id": "q1", "text": "next"})
    finish(registry, command)
    # Another process has neither the previous active-command cache nor a
    # message queue dispatcher, but must still preserve this handoff.
    replica = DaemonNodeRegistry(registry.store, registry.daemon_store, task_store=registry.task_store)
    replica.register(payload, "ui")
    independent = start(replica, "b")
    [other] = poll(replica)
    assert other["sessionId"] == independent["id"]
    assert poll(replica) == []
    change_queue(registry.store, current["id"], "pause")
    [next_task] = poll(replica)
    assert next_task["sessionId"] == waiting["id"]


def test_workspace_arbitration_reads_only_scheduling_fields(tmp_path):
    sessions = make_session_store(tmp_path)
    daemon = make_daemon_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, daemon)
    backend = ServerDaemonNodeBackend(registry)
    node_id = str(uuid4())
    node = {"id": node_id, "status": "ready", "maxConcurrentRuns": 3}
    daemon.register_node({**node, "createdAt": now_iso(), "updatedAt": now_iso()})
    scope = {"workspacePath": "/workspace", "workspaceLayout": "task", "workspaceSubpath": "tasks/shared"}
    previous = sessions.create_session({**scope, "taskGoal": "Previous run"})
    waiting = sessions.create_session({**scope, "taskGoal": "Waiting run"})
    sessions.append_event(previous["id"], relay_event("session.queue", previous["id"], {
        "queue": {"messages": [{"id": "follow-up", "text": "x" * 65_536}], "paused": False},
    }), hydrate_events=False)
    with daemon.engine.begin() as conn:
        conn.execute(insert(daemon.runs).values(
            node_id=node_id, session_id=previous["id"], agent="codex", task_goal="Previous run",
            status="completed", started_at=datetime.now(UTC),
        ))
    request = daemon.create_run_request({
        "nodeId": node_id, "sessionId": waiting["id"], "taskGoal": "Waiting run",
        "assignments": [{"agent": "codex"}], "state": {},
    })
    reads = []

    def observe(_conn, _cursor, statement, _params, context, _many):
        if statement.startswith("SELECT"):
            reads.append((statement, tuple(context.compiled.statement.selected_columns)))

    event.listen(daemon.engine, "before_cursor_execute", observe)
    try:
        assert registry._workspace_contended(request, node_id, [])
        assert backend._deferrable_for_workspace(node, {**scope, "sessionId": waiting["id"]}, [])
        contention_reads = list(reads)
        reads.clear()
        assert daemon.claim_run_request_dispatch(request["id"], "other-replica", 60) is None
        preference_reads = list(reads)
    finally:
        event.remove(daemon.engine, "before_cursor_execute", observe)

    assert all(
        column is not sessions.sessions.c.snapshot
        for _, columns in [*contention_reads, *preference_reads] for column in columns
    )
    assert any("FROM daemon_run_requests" in sql for sql, _ in contention_reads)
    assert all(
        column is not daemon.run_requests.c.assignments and column is not daemon.run_requests.c.state
        for _, columns in contention_reads for column in columns
    )


def test_workspace_preference_projection_preserves_queue_policy(tmp_path):
    sessions = make_session_store(tmp_path)
    daemon = make_daemon_store(tmp_path)
    node_id = str(uuid4())
    daemon.register_node({"id": node_id, "status": "ready", "createdAt": now_iso(), "updatedAt": now_iso()})
    scope = {"workspacePath": "/workspace", "workspaceLayout": "task", "workspaceSubpath": "tasks/shared"}
    thread = sessions.create_session({**scope, "taskGoal": "Queue owner"})
    with daemon.engine.begin() as conn:
        conn.execute(insert(daemon.runs).values(
            node_id=node_id, session_id=thread["id"], agent="codex", task_goal="Previous run",
            status="completed", started_at=datetime.now(UTC),
        ))
    messages = [{"id": "next", "text": "queued"}]
    for patch in (
        {},
        {"messageQueue": {"messages": messages, "paused": True}},
        {"messageQueue": {"messages": []}},
        {"messageQueue": {"messages": [None]}},
        {"permissionRequests": [{"id": "waiting"}]},
        {"permissionRequests": [{"id": "waiting"}], "messageQueue": {"messages": messages, "sendRequested": True}},
        {"pendingDecision": {"id": "decision"}},
        {"inputQuestion": {"id": "question"}},
        {"status": "waiting_for_human"},
        {"workOutcome": "blocked"},
        {"archived": True},
        {"deletionRequestedAt": "legacy marker"},
    ):
        snapshot = {**thread, "messageQueue": {"messages": messages}, **patch}
        overwrite_snapshot(sessions.sessions, sessions.engine, thread["id"], snapshot)
        assert daemon.preferred_workspace_session(node_id, scope) == preferred_thread_id(
            snapshot, follow_up_admitted=False,
        ), patch


def test_waiting_workspace_runs_never_exceed_capacity(runtime):
    registry, _ = runtime
    for name in ("a", "b", "c"):
        start(registry, name)
    with pytest.raises(ValueError, match="capacity_exhausted"):
        start(registry, "d")
    assert len(registry.daemon_store.list_active_runs()) == 3
    start(registry, "a", "queued behind a")
    with pytest.raises(ValueError, match="capacity_exhausted"):
        for index in range(4):
            start(registry, "a", f"deferred {index}")
    assert len(registry.daemon_store.list_active_runs()) == 3
    assert len(registry.daemon_store.list_active_run_requests("node")) <= 6


def test_capacity_one_stays_serial_across_workspaces(runtime):
    registry, payload = runtime
    registry.register({**payload, "maxConcurrentRuns": 1}, "ui")
    first = start(registry, "a")
    [command] = poll(registry)
    assert command["sessionId"] == first["id"]
    with pytest.raises(ValueError, match="capacity_exhausted"):
        start(registry, "b")


def test_workspace_waiters_leave_admission_room_for_free_slots(runtime):
    registry, _ = runtime
    start(registry, "a", "holder")
    poll(registry)
    for index in range(3):
        start(registry, "a", f"waiter {index}")
    with pytest.raises(ValueError, match="capacity_exhausted"):
        start(registry, "a", "deferred queue overflow")
    independent = [start(registry, name) for name in ("b", "c")]
    assert {command["sessionId"] for command in poll(registry)} == {
        session["id"] for session in independent
    }


def test_cancelling_a_workspace_waiter_preserves_the_next_waiter(runtime):
    registry, _ = runtime
    start(registry, "a", "holder")
    [holder] = poll(registry)
    cancelled = start(registry, "a", "cancelled waiter")
    next_session = start(registry, "a", "next waiter")
    request = registry.daemon_store.active_run_request_for_session("node", cancelled["id"])
    assert registry.cancel_run_request_before_delivery(request["id"], "cancel waiter")
    assert poll(registry) == []
    finish(registry, holder)
    [next_command] = poll(registry)
    assert next_command["sessionId"] == next_session["id"]
    assert registry.daemon_store.get_run_request(request["id"])["status"] == "cancelled"
    assert len(registry.daemon_store.list_active_runs("node")) == 1


def test_dispatch_claim_rechecks_capacity_after_stale_admission(runtime):
    registry, payload = runtime
    registry.register({**payload, "maxConcurrentRuns": 1}, "ui")
    # Both replicas admitted while the slot was free. Admission is advisory;
    # only a durable dispatch claim may reserve the execution slot.
    store = registry.daemon_store
    sessions = [registry.store.create_session({
        "workspacePath": "/workspace", "taskGoal": f"stale-{index}",
    }) for index in range(2)]
    requests = [store.create_run_request({
        "nodeId": "node", "sessionId": session["id"], "taskGoal": "stale admission",
        "assignments": [{"agent": "codex"}], "state": {},
    }) for session in sessions]
    other = DatabaseDaemonStore(store.engine.url.render_as_string(hide_password=False))
    assert store.claim_run_request_dispatch(requests[0]["id"], "first", 30)
    assert other.claim_run_request_dispatch(requests[1]["id"], "second", 30) is None
    assert other.get_run_request(requests[1]["id"])["status"] == "running"
    store.update_run_request(requests[0]["id"], {"status": "cancelled"})
    assert other.claim_run_request_dispatch(requests[1]["id"], "retry", 30)


@pytest.mark.parametrize(
    ("same_agent", "second_runtime"),
    [(False, "codex"), (True, "codex"), (False, "claude")],
    ids=["same-runtime", "same-agent", "mixed-runtimes"],
)
def test_logical_agents_share_computer_capacity_across_independent_runs(
    runtime, tmp_path, same_agent, second_runtime
):
    from store_fixtures import make_agent_store, make_agent_placement_store
    from relay.agents.routing import resolve_agent_assignments

    registry, payload = runtime
    run_count = payload["maxConcurrentRuns"]
    if second_runtime == "claude":
        run_count = 4
        registry.register(
            {**payload, "supportedAgents": ["codex", "claude"], "maxConcurrentRuns": run_count},
            "ui",
        )
    agents = make_agent_store(tmp_path)
    placements = make_agent_placement_store(tmp_path)
    first = agents.create_agent("alice", {
        "displayName": "First", "executorKind": "codex", "defaultRole": "implementer",
    })
    second = first if same_agent else agents.create_agent("alice", {
        "displayName": "Second", "executorKind": second_runtime, "defaultRole": "implementer",
    })
    for agent in {a["id"]: a for a in (first, second)}.values():
        placements.create_placement(agent, "node")
    backend = ServerDaemonNodeBackend(registry, agent_store=agents, agent_placement_store=placements)
    selected_agents = (first, second, first, second)[:run_count]
    sessions = []
    task_ids = []
    for index, agent in enumerate(selected_agents):
        task = registry.task_store.create_task({
            "title": f"Independent task {index}", "ownerUserId": "alice", "status": "assigned",
        })
        task_ids.append(task["id"])
        assignments = resolve_agent_assignments(
            [{"agentId": agent["id"]}], user_id="alice", is_admin=False,
            agent_store=agents, placement_store=placements, daemon_nodes=registry.monitor_nodes(),
        )
        sessions.append(backend._run_sync("node", {
            "taskGoal": f"independent task {index}", "assignments": assignments,
            "taskId": task["id"],
            "actorUserId": "alice", "agentFirst": True,
        }))
    commands = poll(registry)
    assert [c["logicalAgentId"] for c in commands] == [agent["id"] for agent in selected_agents]
    assert {c["sessionId"] for c in commands} == {s["id"] for s in sessions}
    assert len({c["runId"] for c in commands}) == run_count
    assert {registry.daemon_store.run_request_for_command(c["id"])["taskId"] for c in commands} == set(task_ids)
    assert {c["workspaceSubpath"] for c in commands} == {f"tasks/{task_id}" for task_id in task_ids}
    assert [c["agent"] for c in commands] == [agent["executorKind"] for agent in selected_agents]
    assert len(registry.daemon_store.list_active_runs("node")) == run_count
    next_task = registry.task_store.create_task({
        "title": "Next task", "ownerUserId": "alice", "status": "assigned",
    })
    next_request = {
        "taskGoal": "next task", "assignments": assignments, "taskId": next_task["id"],
        "actorUserId": "alice", "agentFirst": True,
    }
    with pytest.raises(ValueError, match="capacity_exhausted"):
        backend._run_sync("node", next_request)
    # One run's cancellation settles only its own reservation and Thread.
    registry.handle_event("node", {**terminal(commands[0], "run.cancelled"), "reason": "cancel one"}, "token")
    assert {r["sessionId"] for r in registry.daemon_store.list_active_runs("node")} == {
        command["sessionId"] for command in commands[1:]
    }
    next_session = backend._run_sync("node", next_request)
    [next_command] = poll(registry)
    assert next_command["sessionId"] == next_session["id"]
    assert next_command["logicalAgentId"] == selected_agents[-1]["id"]
    assert len(registry.daemon_store.list_active_runs("node")) == run_count
    for command in [*commands[1:], next_command]:
        finish(registry, command)
    assert registry.daemon_store.list_active_runs("node") == []


@pytest.mark.parametrize("subpath", ["projects/a", "links/repo"])
def test_project_runs_share_workspace_without_serializing(runtime, subpath):
    registry, payload = runtime
    registry.register({**payload, "capabilities": [*payload["capabilities"], "project-links", "project-workspace-scope"]}, "ui")
    backend = ServerDaemonNodeBackend(registry)
    request = {"taskGoal": "parallel project work", "assignments": [{"agent": "codex"}],
               "workspaceLayout": "project", "workspaceSubpath": subpath}
    first = backend._run_sync("node", request)
    [first_command] = poll(registry)
    others = [backend._run_sync("node", request) for _ in range(2)]
    assert {c["sessionId"] for c in poll(registry)} == {s["id"] for s in others}
    assert len(registry.daemon_store.list_active_runs("node")) == 3
    with pytest.raises(ValueError, match="capacity_exhausted"):
        backend._run_sync("node", request)
    finish(registry, first_command)
    next_session = backend._run_sync("node", request)
    assert [c["sessionId"] for c in poll(registry)] == [next_session["id"]]
    assert first["id"] != next_session["id"]


def test_project_follow_up_queue_does_not_block_other_threads_after_restart(runtime):
    from relay.collaboration.queue import change_queue

    registry, payload = runtime
    current = start(registry, "a", layout="project")
    [command] = poll(registry)
    change_queue(registry.store, current["id"], "enqueue", message={"id": "q1", "text": "follow up"})
    finish(registry, command)
    replica = DaemonNodeRegistry(registry.store, registry.daemon_store, task_store=registry.task_store)
    replica.register(payload, "ui")
    other = start(replica, "a", layout="project")
    assert [c["sessionId"] for c in poll(replica)] == [other["id"]]
