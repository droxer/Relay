"""A warm backend replica must respect another replica's committed state."""
import asyncio
from uuid import uuid4

import pytest
from sqlalchemy import event, update

from relay.core.daemon_records import (
    DISPATCH_CLAIM_ID_STATE_KEY,
    EXECUTION_INTERRUPTED_STATE_KEY,
    EXIT_UNCONFIRMED_STATE_KEY,
    NODE_POLL_DRAINED_AT,
)
from relay.daemon_registry import config
from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.execution.lifecycle import ExecutionLifecycleService
from relay.sessions.controller import SessionController
from store_fixtures import make_auth_store, make_daemon_store, make_session_store
from user_ids import user_id

ALICE = user_id("alice")


@pytest.fixture
def replicas(tmp_path):
    make_auth_store(tmp_path).ensure_user("alice")
    sessions, daemon = make_session_store(tmp_path), make_daemon_store(tmp_path)
    first = DaemonNodeRegistry(sessions, daemon)
    payload = dict(sandboxId="node", userId=ALICE, token="token", workspacePath="/workspace",
                   protocolVersion=2, supportedAgents=["codex"], capabilities=["workspace-scope", "thread-workspaces"],
                   status="ready", maxConcurrentRuns=3)
    first.register(payload, "ui")
    second = DaemonNodeRegistry(make_session_store(tmp_path), make_daemon_store(tmp_path))
    return sessions, daemon, first, second, payload


def start(registry, **fields):
    session = asyncio.run(ServerDaemonNodeBackend(registry).run("node", {
        "taskGoal": "work", "assignments": [{"agent": "codex"}], **fields,
    }))
    [command] = registry.take_commands("node", "token", renew_known_active=False)
    return session, command


def test_a_legacy_poll_renews_a_run_leased_by_another_replica(replicas):
    _, daemon, first, second, _ = replicas
    _, command = start(first)
    before = daemon.get_command(command["id"])["leaseExpiresAt"]
    assert second.take_commands("node", "token", lease_seconds=600) == []
    assert daemon.get_command(command["id"])["leaseExpiresAt"] > before


def test_recovery_batch_reads_only_the_live_linked_run_fields(replicas):
    _, daemon, first, second, _ = replicas
    session, command = start(first)
    persisted = daemon.active_run_request_for_session_any_node(session["id"])
    state = {**persisted["state"], "context": "s" * 65_536, EXECUTION_INTERRUPTED_STATE_KEY: "interrupted"}
    assignments = [{**persisted["assignments"][0], "brief": "x" * 65_536}]
    saved = daemon.update_run_request(persisted["id"], {"state": state, "assignments": assignments})
    selected = []

    def capture(_conn, _cursor, statement, _params, context, _many):
        if statement.startswith("SELECT") and "FROM daemon_run_requests" in statement:
            selected.extend(context.compiled.statement.selected_columns)

    event.listen(daemon.engine, "before_cursor_execute", capture)
    try:
        [observed] = daemon.claim_recovery_requests(lease_seconds=0)
    finally:
        event.remove(daemon.engine, "before_cursor_execute", capture)

    assert observed["id"] == saved["id"]
    assert observed["currentCommandId"] == command["id"]
    assert all(column is not daemon.run_requests.c.assignments for column in selected)
    assert "assignments" not in observed and "taskGoal" not in observed
    assert observed["state"] == {EXECUTION_INTERRUPTED_STATE_KEY: "interrupted"}
    second.reap_stale_runs(force=True)
    assert daemon.get_run_request(saved["id"]) == saved
    assert daemon.get_command(command["id"])["status"] == "dispatched"


def test_recovery_batch_does_not_settle_a_request_relinked_after_claim(replicas, monkeypatch):
    sessions, daemon, first, second, _ = replicas
    session, command = start(first)
    SessionController(sessions).fail_session(session["id"], "recover a terminal Thread", hydrate=False)
    [observed] = daemon.claim_recovery_requests()
    replacement = str(uuid4())
    daemon.update_run_request(observed["id"], {"currentCommandId": replacement})
    attempts = []
    monkeypatch.setattr(second, "_settle_request_for_terminal_session", lambda *args: attempts.append(args))

    second._recover_run_request(observed)

    assert attempts == []
    assert daemon.get_run_request(observed["id"])["currentCommandId"] == replacement
    assert daemon.get_command(command["id"])["status"] == "dispatched"


def test_recovery_batch_rechecks_progress_before_stopping_a_timed_out_run(replicas, monkeypatch):
    _, daemon, first, second, _ = replicas
    session, command = start(first)
    request = daemon.active_run_request_for_session_any_node(session["id"])
    daemon.update_run_request(request["id"], {"currentProgressAt": "2000-01-01T00:00:00Z"})
    [observed] = daemon.claim_recovery_requests()
    assert second._stale_run_outcome(observed) == "Daemon run timed out."
    assert daemon.record_run_progress(request["id"], command["id"], runtime_started=True)
    stops = []
    monkeypatch.setattr(second, "cancel_active_run", lambda *args, **kwargs: stops.append(args))

    second._recover_run_request(observed)

    assert stops == []
    assert daemon.get_run_request(request["id"])["status"] == "running"
    assert daemon.get_command(command["id"])["status"] == "dispatched"


def test_recovery_batch_claims_neighbors_of_a_legacy_nonobject_state(replicas):
    _, daemon, first, _, _ = replicas
    first_session, _ = start(first)
    second_session, _ = start(first)
    first_request = daemon.active_run_request_for_session_any_node(first_session["id"])
    second_request = daemon.active_run_request_for_session_any_node(second_session["id"])
    daemon.update_run_request(first_request["id"], {"state": ["old state"]})

    assert {request["id"] for request in daemon.claim_recovery_requests()} == {
        first_request["id"], second_request["id"],
    }


def test_command_delivery_reads_only_run_request_guard_fields(replicas):
    sessions, daemon, _, receiver, _ = replicas
    session = sessions.create_session({"taskGoal": "work", "workspacePath": "/workspace"})
    claim_id = "dispatch-claim"
    request = daemon.create_run_request({
        "nodeId": "node", "sessionId": session["id"], "status": "dispatching",
        "taskGoal": "work", "assignments": [{"agent": "codex", "brief": "a" * 32_768}],
        "state": {DISPATCH_CLAIM_ID_STATE_KEY: claim_id, "context": "s" * 32_768},
    })
    command = {
        "id": str(uuid4()), "type": "run.start", "sessionId": session["id"],
        "runId": str(uuid4()), "agent": "codex", "taskGoal": "work", "_runRequestId": request["id"],
    }
    reads = []

    def capture(_conn, _cursor, statement, _params, _context, _many):
        if statement.startswith("SELECT") and "FROM daemon_run_requests" in statement:
            reads.append(statement.split("\nFROM daemon_run_requests", 1)[0])

    event.listen(daemon.engine, "before_cursor_execute", capture)
    try:
        assert daemon.stage_command("node", command, request_id=request["id"], claim_id="stale") is None
        assert daemon.stage_command("node", command, request_id=request["id"], claim_id=claim_id)
        assert daemon.publish_command(command["id"], request_id=request["id"]) is None
        assert len(reads) == 3
        stage_reads = reads.copy()

        daemon.update_run_request(request["id"], {"status": "running", "currentCommandId": command["id"]})
        reads.clear()
        assert daemon.publish_command(command["id"], request_id=request["id"])["status"] == "queued"
        [delivered] = receiver.take_commands("node", "token", renew_known_active=False)
        assert delivered["id"] == command["id"]
        assert delivered["taskGoal"] == command["taskGoal"]
        assert delivered["leaseId"]
        assert len(reads) == 3
        assert all("daemon_run_requests.assignments" not in sql and "daemon_run_requests.task_goal" not in sql
                   for sql in stage_reads + reads)
        assert all("daemon_run_requests.state" not in sql for sql in reads)
    finally:
        event.remove(daemon.engine, "before_cursor_execute", capture)


def test_completed_commands_leave_no_command_cache_on_the_dispatching_replica(replicas):
    _, daemon, first, second, _ = replicas
    for _ in range(3):
        session, command = start(first)
        second.handle_event("node", dict(
            type="run.completed", commandId=command["id"], sessionId=session["id"],
            runId=command["runId"], leaseId=command["leaseId"], agent="codex", exitCode=0,
        ), "token")
        assert daemon.get_command(command["id"])["status"] == "completed"
    assert not getattr(first, "active_commands", {})


def test_other_replica_reaps_leased_command_without_loading_its_payload(replicas):
    _, daemon, first, second, _ = replicas
    session, command = start(first)
    stored = daemon.get_command(command["id"])
    large_command = {**stored["command"], "taskGoal": "context" * 16_384}
    with daemon.engine.begin() as conn:
        conn.execute(update(daemon.commands).where(daemon.commands.c.id == command["id"]).values(command=large_command))

    reads = []

    def capture(_conn, _cursor, statement, params, context, _many):
        values = params.values() if isinstance(params, dict) else params
        if statement.startswith("SELECT") and "WHERE daemon_commands.id =" in statement and command["id"] in values:
            reads.append(tuple(context.compiled.statement.selected_columns))

    event.listen(daemon.engine, "before_cursor_execute", capture)
    try:
        second.reap_stale_runs(force=True)
    finally:
        event.remove(daemon.engine, "before_cursor_execute", capture)

    [selected] = reads
    assert any(column is daemon.commands.c.lease_expires_at for column in selected)
    assert all(column is not daemon.commands.c.command for column in selected)
    assert daemon.get_command(command["id"]) == {**stored, "command": large_command}
    assert daemon.active_run_request_for_session_any_node(session["id"])["status"] == "running"


def test_other_replica_recovers_the_terminal_event_from_a_linked_command(replicas):
    sessions, daemon, first, second, _ = replicas
    session, command = start(first)
    completed = dict(
        type="run.completed", commandId=command["id"], sessionId=session["id"],
        runId=command["runId"], leaseId=command["leaseId"], agent="codex", exitCode=0,
        agentLog="completed before the replica restarted",
    )
    assert daemon.mark_command_completed("node", completed)
    request = daemon.active_run_request_for_session_any_node(session["id"])
    assert request["status"] == "running"

    second.reap_stale_runs(force=True)

    thread = sessions.get_session(session["id"])
    assert thread["status"] == "completed"
    assert thread["agentRuns"][-1]["agentLog"] == completed["agentLog"]
    assert daemon.get_run_request(request["id"])["status"] == "completed"


def test_progress_throttle_discards_expired_keys(replicas, monkeypatch):
    from relay.daemon_registry.runs import events

    _, daemon, registry, _, _ = replicas
    now = 0.0
    writes = []

    def record(request_id, command_id, *, runtime_started):
        writes.append(request_id)
        return True

    monkeypatch.setattr(events.time, "monotonic", lambda: now)
    monkeypatch.setattr(daemon, "record_run_progress", record)
    monkeypatch.setattr(events.config, "DAEMON_RUN_PROGRESS_PERSIST_INTERVAL_SECONDS", 1)
    for _ in range(2):
        registry._note_run_progress("first", "command")
    now = 2.0
    registry._note_run_progress("second", "command")
    assert writes == ["first", "second"]
    assert list(registry._last_progress_persisted_at) == ["second"]
    monkeypatch.setattr(events, "_PROGRESS_CACHE_LIMIT", 2)
    registry._note_run_progress("third", "command")
    registry._note_run_progress("fourth", "command")
    assert list(registry._last_progress_persisted_at) == ["third", "fourth"]


def test_warm_replica_never_delivers_work_after_drain(replicas):
    _, daemon, first, second, payload = replicas
    first.take_commands("node", "token")
    second.is_dispatchable("node")  # Warm its poll observation before the drain.
    first.heartbeat("node", "token", state="draining")
    daemon.enqueue_command("node", {"id": "refresh", "type": "runtime.refresh"})
    assert second.take_commands("node", "token") == []
    assert not second.is_dispatchable("node")
    assert daemon.get_node("node")["lastPollAt"] == NODE_POLL_DRAINED_AT
    first.register(payload, "ui")
    assert second.is_dispatchable("node")
    assert len(second.take_commands("node", "token")) == 1


@pytest.mark.parametrize("draining_first", [False, True])
def test_late_run_reports_do_not_revive_a_stopped_daemon(replicas, draining_first):
    sessions, daemon, first, second, payload = replicas
    session, command = start(first)
    if draining_first:
        first.heartbeat("node", "token", state="draining")
    first.heartbeat("node", "token", state="stopped")

    event = dict(commandId=command["id"], sessionId=session["id"], runId=command["runId"],
                 agent="codex", leaseId=command["leaseId"])
    second.handle_event("node", dict(type="run.output", stream="stdout", sequence=0, text="late", **event), "token")
    assert daemon.get_node("node")["status"] == "stopped"

    second.handle_event("node", dict(type="run.cancelled", reason="Daemon stopped.", **event), "token")
    assert sessions.get_session(session["id"])["status"] == "cancelled"
    assert second.get("node")["status"] == "stopped"
    assert daemon.get_node("node")["status"] == "stopped"
    assert second.take_commands("node", "token") == []
    assert not second.is_dispatchable("node")

    first.register(payload, "ui")
    assert second.is_dispatchable("node")


@pytest.mark.parametrize("field,value", [
    ("disabledAgents", ["codex"]), ("agentRoleDefaults", {"codex": "reviewer"}),
    ("agentRoleOverrides", {"codex": "planner"}),
])
def test_registration_on_warm_replica_cannot_restore_cleared_setting(replicas, field, value):
    _, daemon, first, second, payload = replicas
    setter = {"disabledAgents": "set_disabled_agents", "agentRoleDefaults": "set_agent_role_defaults",
              "agentRoleOverrides": "set_agent_role_overrides"}[field]
    getattr(first, setter)("node", value)
    second.is_dispatchable("node")
    getattr(first, setter)("node", [] if isinstance(value, list) else {})
    second.register(payload, "ui")
    assert not daemon.get_node("node").get(field)


@pytest.mark.parametrize("event_type", ["run.output", "run.output.batch", "run.collaboration"])
def test_streamed_event_retries_are_deduplicated_across_warm_replicas(replicas, event_type):
    sessions, _, first, second, _ = replicas
    session, command = start(first)
    def event(sequence):
        fields = {"stream": "stdout", "text": str(sequence)}
        if event_type == "run.output.batch":
            fields = {"entries": [{**fields, "sequence": sequence}]}
        elif event_type == "run.collaboration":
            fields = {"collaboration": {"kind": "finding", "text": str(sequence)}}
        return dict(type=event_type, commandId=command["id"], sessionId=session["id"],
                    runId=command["runId"], agent="codex", leaseId=command["leaseId"],
                    sequence=sequence, **fields)
    first.handle_event("node", event(0), "token")
    second.handle_event("node", event(1), "token")
    first.handle_event("node", event(1), "token")
    second.handle_event("node", event(2), "token")
    first.handle_event("node", event(2), "token")
    stored_type = event_type.replace("run.", "agent.")
    events = [item for item in sessions.get_session(session["id"])["events"] if item["type"] == stored_type]
    assert len(events) == 3


def test_reconciliation_cannot_release_a_newer_execution(replicas, monkeypatch):
    _, daemon, first, second, _ = replicas
    session, old = start(first)
    request = daemon.active_run_request_for_session_any_node(session["id"])
    daemon.update_run_request(request["id"], {"state": {**request["state"], EXIT_UNCONFIRMED_STATE_KEY: True}})
    lifecycle = ExecutionLifecycleService(first, None)
    original = lifecycle.status
    replacement = []
    def status_after_another_replica_admits(snapshot):
        status = original(snapshot)
        if status["canReportGone"] and not replacement:
            second.handle_event("node", dict(type="run.cancelled", commandId=old["id"],
                sessionId=session["id"], runId=old["runId"], agent="codex", leaseId=old["leaseId"],
                reason="Old execution exited."), "token")
            # Same-thread interleaving models the race between the eligibility
            # observation and reconciliation's durable admission lock.
            new_session = ServerDaemonNodeBackend(second)._run_sync("node", {
                "taskGoal": "replacement", "sessionId": session["id"], "assignments": [{"agent": "codex"}],
            })
            assert new_session["id"] == session["id"]
            replacement.extend(second.take_commands("node", "token"))
        return status
    monkeypatch.setattr(lifecycle, "status", status_after_another_replica_admits)
    lifecycle.reconcile(session["id"], "alice")
    assert daemon.get_command(replacement[0]["id"])["status"] == "dispatched"
    assert daemon.active_run_request_for_session_any_node(session["id"]) is not None


@pytest.mark.parametrize("during", ["touch", "claim"])
def test_poll_cannot_overwrite_a_concurrent_drain(replicas, monkeypatch, during):
    _, daemon, first, second, _ = replicas
    first.take_commands("node", "token")
    second.is_dispatchable("node")
    daemon.enqueue_command("node", {"id": "refresh", "type": "runtime.refresh"})
    monkeypatch.setattr(config, "DAEMON_NODE_SEEN_PERSIST_INTERVAL_SECONDS", 0)
    seam = "touch_node_observation" if during == "touch" else "take_queued_commands"
    operation = getattr(second.daemon_store, seam)
    drained = False
    def drain_before_poll_operation(*args, **kwargs):
        nonlocal drained
        if not drained:
            drained = True
            first.heartbeat("node", "token", state="draining")
        return operation(*args, **kwargs)
    monkeypatch.setattr(second.daemon_store, seam, drain_before_poll_operation)
    assert second.take_commands("node", "token") == []
    assert drained
    assert daemon.get_node("node")["lastPollAt"] == NODE_POLL_DRAINED_AT


def test_registration_preserves_setting_cleared_after_its_initial_read(replicas, monkeypatch):
    _, daemon, first, second, payload = replicas
    first.set_disabled_agents("node", ["codex"])
    register = second.daemon_store.register_node
    def clear_before_registration_write(node, **kwargs):
        first.set_disabled_agents("node", [])
        return register(node, **kwargs)
    monkeypatch.setattr(second.daemon_store, "register_node", clear_before_registration_write)
    observed = second.register(payload, "ui")
    assert not daemon.get_node("node").get("disabledAgents")
    assert not observed.get("disabledAgents")


def test_failed_stream_write_does_not_consume_its_durable_cursor(replicas, monkeypatch):
    sessions, daemon, first, second, _ = replicas
    session, command = start(first)
    append = sessions.append_event
    def fail_after_append(*args, **kwargs):
        append(*args, **kwargs)
        raise RuntimeError("injected output failure")
    event = dict(type="run.output", commandId=command["id"], sessionId=session["id"],
                 runId=command["runId"], agent="codex", leaseId=command["leaseId"],
                 stream="stdout", sequence=0, text="retained")
    monkeypatch.setattr(sessions, "append_event", fail_after_append)
    with pytest.raises(RuntimeError, match="injected output failure"):
        first.handle_event("node", event, "token")
    assert not [e for e in sessions.get_session(session["id"])["events"] if e["type"] == "agent.output"]
    assert not first.output_for_run(session["id"], command["runId"])
    monkeypatch.setattr(sessions, "append_event", append)
    second.handle_event("node", event, "token")
    first.handle_event("node", event, "token")
    assert len([e for e in sessions.get_session(session["id"])["events"] if e["type"] == "agent.output"]) == 1
    assert daemon.get_command(command["id"])["command"]["_outputSequences"] == {"stdout": 0}


def test_terminal_report_reuses_persisted_output_across_replicas(replicas, monkeypatch):
    sessions, daemon, first, second, _ = replicas
    session, command = start(first)
    fields = dict(commandId=command["id"], sessionId=session["id"], runId=command["runId"],
                  agent="codex", leaseId=command["leaseId"])
    first.handle_event("node", dict(type="run.output.batch", entries=[
        {"stream": "stdout", "text": "first", "sequence": 0},
        {"stream": "stderr", "text": "last", "sequence": 1},
    ], **fields), "token")

    def unbounded_history(*args, **kwargs):
        pytest.fail("Terminal report read the full thread event log")

    with monkeypatch.context() as patch:
        patch.setattr(second.store, "get_session", unbounded_history)
        patch.setattr(second.store, "get_session_with_events", unbounded_history)
        second.handle_event("node", dict(type="run.completed", exitCode=0, **fields), "token")

    finished = sessions.get_session(session["id"])
    assert daemon.get_command(command["id"])["status"] == "completed"
    assert finished["status"] == "completed"
    assert finished["agentRuns"][0]["agentLog"] == "firstlast"


def test_reconciliation_rolls_back_its_assertion_when_command_write_fails(replicas, monkeypatch):
    sessions, daemon, first, _, _ = replicas
    session, command = start(first)
    request = daemon.active_run_request_for_session_any_node(session["id"])
    daemon.update_run_request(request["id"], {"state": {**request["state"], EXIT_UNCONFIRMED_STATE_KEY: True}})
    def fail(*args, **kwargs):
        raise RuntimeError("injected cancellation failure")
    monkeypatch.setattr(daemon, "mark_command_cancelled", fail)
    with pytest.raises(RuntimeError, match="injected cancellation failure"):
        ExecutionLifecycleService(first, None).reconcile(session["id"], "alice")
    assert not [e for e in sessions.get_session(session["id"])["events"] if e["type"] == "session.execution_reconciled"]
    assert daemon.get_command(command["id"])["status"] == "dispatched"
    assert daemon.active_run_request_for_session_any_node(session["id"]) is not None
