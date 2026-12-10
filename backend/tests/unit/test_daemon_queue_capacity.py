"""Durable queue saturation is a retryable Computer capacity wait."""

from uuid import uuid4

import pytest
from sqlalchemy import event

from relay.agents.routing import dispatch_failure_code
from relay.core.ids import now_iso
from relay.core.daemon_records import ComputerRunCapacityError
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.persistence.events import relay_event
from store_fixtures import make_daemon_store, make_session_store, overwrite_snapshot


def test_full_queue_reports_capacity_and_accepts_work_after_release(tmp_path):
    store = make_daemon_store(tmp_path)
    node_id = str(uuid4())
    store.register_node({
        "id": node_id, "status": "ready", "agents": {"codex": "ready"},
        "maxConcurrentRuns": 1, "createdAt": now_iso(), "updatedAt": now_iso(),
    })

    def request():
        return {
            "nodeId": node_id, "sessionId": str(uuid4()), "taskGoal": "work",
            "assignments": [{"agent": "codex"}], "state": {},
        }

    first, _second = [store.create_run_request(request()) for _ in range(2)]
    overflow = request()
    with pytest.raises(ComputerRunCapacityError) as caught:
        store.create_run_request(overflow)
    assert dispatch_failure_code(caught.value) == "capacity_exhausted"
    assert len(store.list_active_run_requests(node_id)) == 2
    store.update_run_request(first["id"], {"status": "cancelled"})
    assert store.create_run_request(overflow)["sessionId"] == overflow["sessionId"]


def test_run_reservation_reads_thread_marker_and_only_returns_full_state_for_its_retry(tmp_path):
    daemons = make_daemon_store(tmp_path)
    sessions = make_session_store(tmp_path)
    daemons.session_store = sessions
    node_id = str(uuid4())
    daemons.register_node({
        "id": node_id, "status": "ready", "maxConcurrentRuns": 2,
        "createdAt": now_iso(), "updatedAt": now_iso(),
    })
    thread = sessions.create_session({"taskGoal": "Parallel workflow", "workspacePath": "/work"})
    parent = {
        "id": str(uuid4()), "nodeId": node_id, "sessionId": thread["id"], "taskGoal": "Parent",
        "assignments": [{"agent": "codex", "brief": "p" * 32_768}],
        "state": {"_relay_parallel_workflow": True, "context": "p" * 32_768},
        "status": "prepared",
    }
    daemons.create_run_request(parent)
    child = {
        "id": str(uuid4()), "nodeId": node_id, "sessionId": thread["id"], "taskGoal": "Child",
        "assignments": [{"agent": "codex"}], "state": {"result": "retained"},
        "parentRequestId": parent["id"],
    }
    reads = []

    def observe(_conn, _cursor, statement, _params, _context, _many):
        if statement.startswith("SELECT"):
            reads.append(statement)

    event.listen(daemons.engine, "before_cursor_execute", observe)
    try:
        created = daemons.create_run_request(child)
        assert created["parentRequestId"] == parent["id"]
        snapshot_read = next(sql for sql in reads if "FROM sessions" in sql)
        assert "AS deletion_requested" in snapshot_read
        node_read = next(sql for sql in reads if "FROM daemon_nodes" in sql)
        assert node_read.startswith("SELECT daemon_nodes.id, daemon_nodes.max_concurrent_runs")
        assert reads.index(snapshot_read) < reads.index(node_read)
        active_reads = [sql for sql in reads if "FROM daemon_run_requests" in sql]
        assert len(active_reads) == 1
        assert "THEN daemon_run_requests.state END AS state" in active_reads[0]
        assert "THEN daemon_run_requests.assignments END AS assignments" in active_reads[0]

        reads.clear()
        persisted = daemons.create_run_request({**child, "state": {"result": "replacement"}})
        assert persisted == created
        assert len([sql for sql in reads if "FROM daemon_run_requests" in sql]) == 1
    finally:
        event.remove(daemons.engine, "before_cursor_execute", observe)

    # Older snapshots can still carry a truthy marker without a timestamp projection.
    overwrite_snapshot(sessions.sessions, sessions.engine, thread["id"], {
        **thread, "deletionRequestedAt": "legacy deletion marker",
    })
    with pytest.raises(ValueError, match="deletion has been requested"):
        daemons.create_run_request(child)


def test_activating_a_run_rechecks_thread_status_without_hydrating_its_snapshot(tmp_path, monkeypatch):
    daemons = make_daemon_store(tmp_path)
    sessions = make_session_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, daemons)
    node_id = str(uuid4())
    daemons.register_node({"id": node_id, "status": "ready", "createdAt": now_iso(), "updatedAt": now_iso()})
    thread_id = sessions.create_session({"taskGoal": "Activate a run", "workspacePath": "/work"})["id"]
    request = registry.prepare_run_request(node_id, thread_id, "work", [{"agent": "codex"}], {})
    update = daemons.update_run_request_if_status
    read_header = sessions.get_session_header
    full_reads = []

    def cancel_thread_during_activation(*args, **kwargs):
        result = update(*args, **kwargs)
        sessions.append_event(thread_id, relay_event("session.status", thread_id, {
            "status": "cancelled", "phase": "cancelled",
        }), hydrate_events=False)
        return result

    def observe_header(session_id, **kwargs):
        full_reads.append(session_id)
        return read_header(session_id, **kwargs)

    monkeypatch.setattr(daemons, "update_run_request_if_status", cancel_thread_during_activation)
    monkeypatch.setattr(sessions, "get_session_header", observe_header)
    with pytest.raises(ValueError, match="cannot activate collaboration request for cancelled session"):
        registry.activate_run_request(request["id"])
    assert daemons.take_queued_commands(node_id) == []
    assert full_reads == []


@pytest.mark.parametrize(("index", "assignment", "runtime_limit", "saturates_codex", "staged"), [
    (1, {"executorKind": "codex", "agent": "claude"}, 1, True, True),
    (1, {"executorKind": "", "agent": "codex"}, 1, True, False),
    (-1, {"agent": "codex"}, 1, False, False),
    (2, {"agent": "codex"}, 1, False, False),
    (1, {"agent": "codex"}, True, False, False),
], ids=["chosen-executor", "legacy-agent", "negative-index", "missing-index", "invalid-boolean-limit"])
def test_dispatch_capacity_reads_only_the_competing_assignment_runtime(
    tmp_path, index, assignment, runtime_limit, saturates_codex, staged,
):
    store = make_daemon_store(tmp_path)
    replica = make_daemon_store(tmp_path)
    node_id = str(uuid4())
    store.register_node({
        "id": node_id, "status": "ready", "agents": {"codex": "ready", "claude": "ready"},
        "maxConcurrentRuns": 2,
        "agentDetails": {"codex": {"maxConcurrentRuns": runtime_limit, "diagnostics": "d" * 65_536}},
        "createdAt": now_iso(), "updatedAt": now_iso(),
    })
    competing = store.create_run_request({
        "nodeId": node_id, "sessionId": str(uuid4()), "taskGoal": "existing claim", "status": "dispatching",
        "assignments": [{"agent": "claude"}, {**assignment, "brief": "p" * 65_536}], "currentIndex": index,
        "state": {"_relay_dispatch_claim_id": "existing", "context": "s" * 65_536},
    })
    if staged:
        assert store.stage_command(node_id, {
            "id": str(uuid4()), "type": "run.start", "sessionId": competing["sessionId"],
            "runId": str(uuid4()), "agent": "codex", "taskGoal": "existing claim", "_runRequestId": competing["id"],
        }, request_id=competing["id"], claim_id="existing")
    codex, claude = [store.create_run_request({
        "nodeId": node_id, "sessionId": str(uuid4()), "taskGoal": "next claim",
        "assignments": [{"agent": agent}], "state": {},
    }) for agent in ("codex", "claude")]
    competing_reads, detail_reads = [], []

    def capture(_conn, _cursor, statement, _params, context, _many):
        if not statement.startswith("SELECT"):
            return
        if "WHERE daemon_run_requests.node_id =" in statement:
            competing_reads.append(tuple(context.compiled.statement.selected_columns))
        if "FROM daemon_node_agents" in statement:
            detail_reads.append(tuple(context.compiled.statement.selected_columns))

    event.listen(replica.engine, "before_cursor_execute", capture)
    try:
        assert (replica.claim_run_request_dispatch(codex["id"], "codex", 30) is None) is saturates_codex
        assert (replica.claim_run_request_dispatch(claude["id"], "claude", 30) is not None) is saturates_codex
    finally:
        event.remove(replica.engine, "before_cursor_execute", capture)

    assert len(competing_reads) == 2
    assert all(column is not store.run_requests.c.assignments and column is not store.run_requests.c.state
               for selected in competing_reads for column in selected)
    assert detail_reads
    assert all(column is not store.node_agents.c.details for selected in detail_reads for column in selected)
    assert store.get_run_request(competing["id"]) == competing
