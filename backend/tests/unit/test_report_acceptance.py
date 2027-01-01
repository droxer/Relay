"""Durable report receipts commit with effects, not merely HTTP success."""
from hashlib import sha256

import pytest
from relay.core.ids import new_database_id
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.daemon_registry.records import CommandEventMismatchError
from store_fixtures import make_auth_store, make_daemon_store, make_session_store


def fixture(tmp_path):
    sessions = make_session_store(tmp_path)
    daemons = make_daemon_store(tmp_path)
    registry = DaemonNodeRegistry(sessions, daemons)
    owner = make_auth_store(tmp_path).ensure_user("alice")["id"]
    registry.register({"sandboxId": "node", "userId": owner, "token": "secret",
                       "workspacePath": "/workspace", "protocolVersion": 2, "supportedAgents": ["codex"]})
    session = sessions.create_session({"workspacePath": "/workspace", "taskGoal": "test"})
    command = {"id": new_database_id(), "type": "run.start", "sessionId": session["id"],
               "runId": new_database_id(), "agent": "codex", "taskGoal": "test"}
    daemons.enqueue_command("node", command)
    [delivered] = daemons.take_queued_commands("node")
    event = {"type": "run.output", "commandId": command["id"], "sessionId": session["id"],
             "runId": command["runId"], "agent": "codex", "leaseId": delivered["leaseId"],
             "stream": "stdout", "sequence": 0, "text": "hello", "replayed": True}
    return registry, sessions, event


def test_report_receipt_is_durable_idempotent_and_payload_bound(tmp_path):
    registry, sessions, event = fixture(tmp_path)
    report_id = sha256(b'identity').hexdigest()
    digest = sha256(b'payload').hexdigest()
    registry.handle_durable_report("node", event, "secret", report_id, digest)
    registry.handle_durable_report("node", event, "secret", report_id, digest)
    output = [item for item in sessions.get_session(event['sessionId'])['events'] if item['type'] == 'agent.output']
    assert len(output) == 1
    with pytest.raises(CommandEventMismatchError):
        registry.handle_durable_report("node", {**event, "text": "changed"}, "secret", report_id, 'b' * 64)
    with pytest.raises(PermissionError):
        registry.handle_durable_report("node", event, "wrong", report_id, digest)


@pytest.mark.parametrize("replayed", [False, True])
def test_late_output_keeps_exact_lease_and_is_persisted_once(tmp_path, replayed):
    registry, sessions, event = fixture(tmp_path)
    terminal = {key: value for key, value in event.items()
                if key not in ("stream", "sequence", "text", "replayed")}
    registry.handle_event("node", {**terminal, "type": "run.completed", "exitCode": 0}, "secret")
    late = {**event, "replayed": replayed}
    registry.handle_event("node", late, "secret")
    registry.handle_event("node", late, "secret")
    output = [item for item in sessions.get_session(event["sessionId"])["events"]
              if item["type"] == "agent.output"]
    assert [item["text"] for item in output] == ["hello"]
    assert registry.daemon_store.get_command(event["commandId"])["status"] == "completed"
    for lease in (None, "wrong-lease"):
        with pytest.raises(CommandEventMismatchError):
            registry.handle_event("node", {**late, "leaseId": lease}, "secret")


@pytest.mark.parametrize("lease", [None, "wrong-lease"])
def test_late_output_lease_mismatch_is_retryable_without_acceptance(tmp_path, lease):
    import json
    from relay.api.computers.daemon_reports import _accept_batch

    registry, sessions, event = fixture(tmp_path)
    terminal = {key: value for key, value in event.items()
                if key not in ("stream", "sequence", "text", "replayed")}
    registry.handle_event("node", {**terminal, "type": "run.completed", "exitCode": 0}, "secret")
    late = {**event, "leaseId": lease}
    body = json.dumps(late)
    report = {"id": "a" * 64, "digest": sha256(body.encode()).hexdigest(), "body": body}
    [receipt] = _accept_batch(registry, "node", "secret", [report])
    assert receipt["status"] == 503
    assert not registry.daemon_store.report_was_accepted("node", event["commandId"], report["id"], report["digest"])
    assert not any(item["type"] == "agent.output"
                   for item in sessions.get_session(event["sessionId"])["events"])


@pytest.mark.parametrize('batch', [False, True])
def test_two_registry_replicas_accept_one_effect_for_concurrent_copies(tmp_path, batch):
    import json
    from relay.api.computers.daemon_reports import _accept_batch
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    registry, sessions, event = fixture(tmp_path)
    if registry.daemon_store.engine.dialect.name != 'postgresql':
        pytest.skip('Cross-replica row locking requires PostgreSQL.')
    replica = DaemonNodeRegistry(make_session_store(tmp_path), make_daemon_store(tmp_path))
    barrier = Barrier(2)
    body = json.dumps(event)
    report = {'id': '0' * 64, 'digest': sha256(body.encode()).hexdigest(), 'body': body}

    def accept(target):
        barrier.wait(timeout=10)
        if batch:
            [receipt] = _accept_batch(target, 'node', 'secret', [report])
            assert receipt['status'] == 200
        else:
            target.handle_durable_report('node', event, 'secret', report['id'], report['digest'])
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(accept, (registry, replica)))
    output = [item for item in sessions.get_session(event['sessionId'])['events'] if item['type'] == 'agent.output']
    assert len(output) == 1


def test_terminal_receipt_commits_before_cross_resource_finalization(tmp_path, monkeypatch):
    from sqlalchemy import select
    from relay.persistence.tables.daemon_reports import report_receipts
    registry, _, event = fixture(tmp_path)
    if registry.daemon_store.engine.dialect.name != 'postgresql':
        pytest.skip('Independent commit visibility requires PostgreSQL.')
    visible = []
    def finalize(_event):
        with registry.daemon_store.engine.connect() as conn:
            visible.append(conn.scalar(select(report_receipts.c.report_id).where(report_receipts.c.command_id == event['commandId'])))
        return False
    monkeypatch.setattr(registry, '_claim_and_advance_run_request', finalize)
    terminal = {key: value for key, value in event.items() if key not in ('stream', 'sequence', 'text', 'replayed')}
    registry.handle_durable_report('node', {**terminal, 'type': 'run.completed', 'exitCode': 0}, 'secret', '0' * 64, 'b' * 64)
    assert visible == ['0' * 64]


def test_terminal_ingestion_excludes_local_heartbeat_before_database_locks(tmp_path, monkeypatch):
    from contextlib import contextmanager
    from threading import Event, Thread
    registry, _, event = fixture(tmp_path)
    acquired = Event()
    workers = []
    original = registry.daemon_store.report_ingest_scope
    def heartbeat_scope():
        with registry.dispatch_scope(['node']):
            acquired.set()
    @contextmanager
    def observed_scope(node_id):
        worker = Thread(target=heartbeat_scope, daemon=True)
        workers.append(worker)
        worker.start()
        # A competing heartbeat must wait before it can hold a local lock
        # while this request owns node/thread/command database rows.
        assert not acquired.wait(.05)
        with original(node_id):
            yield
    monkeypatch.setattr(registry.daemon_store, 'report_ingest_scope', observed_scope)
    terminal = {key: value for key, value in event.items() if key not in ('stream', 'sequence', 'text', 'replayed')}
    registry.handle_durable_report('node', {**terminal, 'type': 'run.completed', 'exitCode': 0}, 'secret', '0' * 64, 'b' * 64)
    for worker in workers:
        worker.join(timeout=2)
    assert acquired.is_set()


def test_missing_predecessor_is_retryable_and_does_not_consume_receipt(tmp_path):
    registry, sessions, event = fixture(tmp_path)
    with pytest.raises(ValueError, match='predecessor'):
        registry.handle_durable_report('node', {**event, 'sequence': 1}, 'secret', '1' * 64, 'a' * 64)
    registry.handle_durable_report('node', event, 'secret', '0' * 64, 'b' * 64)
    registry.handle_durable_report('node', {**event, 'sequence': 1}, 'secret', '1' * 64, 'a' * 64)
    output = [item for item in sessions.get_session(event['sessionId'])['events'] if item['type'] == 'agent.output']
    assert len(output) == 2


def test_failed_ingestion_rolls_back_receipt_and_cursor(tmp_path, monkeypatch):
    registry, sessions, event = fixture(tmp_path)
    original = sessions.append_event
    def fail(*args, **kwargs):
        raise RuntimeError('injected append failure')
    monkeypatch.setattr(sessions, 'append_event', fail)
    with pytest.raises(RuntimeError, match='injected'):
        registry.handle_durable_report('node', event, 'secret', '0' * 64, 'b' * 64)
    monkeypatch.setattr(sessions, 'append_event', original)
    registry.handle_durable_report('node', event, 'secret', '0' * 64, 'b' * 64)
    assert any(item['type'] == 'agent.output' for item in sessions.get_session(event['sessionId'])['events'])


def test_wire_requires_digest_and_returns_receipt_only_after_acceptance(tmp_path):
    from dataclasses import replace
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app
    registry, sessions, event = fixture(tmp_path)
    app = create_app(str(tmp_path / 'app'))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    raw = json.dumps(event)
    headers = {'Authorization': 'Bearer secret', 'Content-Type': 'application/json',
               'X-Relay-Report-Id': '0' * 64, 'X-Relay-Report-Digest': sha256(raw.encode()).hexdigest()}
    url = '/api/v1/daemon-nodes/node/events'
    result = client.post(url, content=raw, headers={**headers, 'X-Relay-Report-Digest': 'b' * 64})
    assert result.status_code == 400
    result = client.post(url, content=raw, headers=headers)
    assert result.status_code == 200, result.text
    assert result.headers['X-Relay-Report-Id'] == headers['X-Relay-Report-Id']
    assert result.headers['X-Relay-Report-Digest'] == headers['X-Relay-Report-Digest']


@pytest.mark.parametrize("durable", [False, True])
def test_wire_late_output_retries_lease_conflicts_but_rejects_wrong_ownership(tmp_path, durable):
    from dataclasses import replace
    import json
    from fastapi.testclient import TestClient
    from loguru import logger
    from relay.app import create_app

    registry, _, event = fixture(tmp_path)
    terminal = {key: value for key, value in event.items()
                if key not in ("stream", "sequence", "text", "replayed")}
    registry.handle_event("node", {**terminal, "type": "run.completed", "exitCode": 0}, "secret")
    app = create_app(str(tmp_path / "app"))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)

    def post(payload):
        raw = json.dumps(payload)
        headers = {"Authorization": "Bearer secret", "Content-Type": "application/json"}
        if durable:
            headers.update({"X-Relay-Report-Id": "a" * 64,
                            "X-Relay-Report-Digest": sha256(raw.encode()).hexdigest()})
        return client.post("/api/v1/daemon-nodes/node/events", content=raw, headers=headers)

    logs = []
    sink = logger.add(lambda message: logs.append(message.record), level="DEBUG")
    try:
        result = post({**event, "leaseId": "wrong-lease"})
    finally:
        logger.remove(sink)
    assert result.status_code == 503, result.text
    assert result.headers["Retry-After"] == "1"
    rejected = next(record["extra"] for record in logs if record["message"] == "Daemon node event rejected")
    assert rejected["event_type"] == "run.output"
    assert rejected["command_id"] == event["commandId"]
    assert rejected["reason"] == "late_output_lease_mismatch"
    assert post({**event, "runId": new_database_id()}).status_code == 409
    assert post(event).status_code == 200


def test_transport_incident_updates_preserve_read_state_and_do_not_duplicate(tmp_path):
    from relay.persistence.notification.store import DatabaseNotificationStore
    from store_fixtures import sqlite_url
    store = DatabaseNotificationStore(sqlite_url(tmp_path), create_schema=True)
    rows = [{'user_id': 'alice', 'kind': 'computer_transport', 'dedupeKey': 'node/episode',
             'data': {'nodeId': 'node', 'causes': ['communication']}}]
    store.update_incident(rows)
    initial = store.list_for_user('alice')['notifications'][0]
    store.mark_read('alice', [initial['id']])
    rows[0]['data'] = {'nodeId': 'node', 'causes': [], 'recovered': True}
    store.update_incident(rows)
    notices = store.list_for_user('alice')['notifications']
    assert len(notices) == 1
    assert notices[0]['readAt'] is not None
    assert notices[0]['data']['recovered'] is True


@pytest.mark.parametrize(('owner', 'actor', 'allowed'), [
    ('alice', {'userId': 'alice', 'isAdmin': False}, True),
    ('alice', {'userId': 'bob', 'isAdmin': True}, False),
    ('alice', {'userId': 'bob', 'isAdmin': False}, False),
    (None, {'userId': 'admin', 'isAdmin': True}, True),
    (None, {'userId': 'bob', 'isAdmin': False}, False),
])
def test_transport_diagnostics_are_private_to_owner_or_shared_hardware_admin(monkeypatch, owner, actor, allowed):
    from types import SimpleNamespace
    from fastapi import HTTPException
    from relay.api.computers import daemon_wire
    monkeypatch.setattr(daemon_wire, 'request_actor', lambda *_args: actor)
    node = {'id': 'node', 'userId': owner}
    ctx = SimpleNamespace(auth_store=None, registry=SimpleNamespace(get=lambda _id: node),
                          daemon_store=SimpleNamespace(transport_status=lambda _id: {'state': 'healthy'}))
    if allowed:
        assert daemon_wire.computer_transport('node', None, ctx) == {'state': 'healthy'}
    else:
        with pytest.raises(HTTPException) as error:
            daemon_wire.computer_transport('node', None, ctx)
        assert error.value.status_code == 403


def test_storage_protected_poll_keeps_starts_queued_but_delivers_cancel(tmp_path):
    _, _, event = fixture(tmp_path)
    daemons = make_daemon_store(tmp_path)
    start = {'id': new_database_id(), 'type': 'run.start', 'sessionId': event['sessionId'], 'runId': new_database_id(), 'agent': 'codex', 'taskGoal': 'test'}
    cancel = {'id': new_database_id(), 'type': 'run.cancel', 'commandId': event['commandId'], 'sessionId': event['sessionId'], 'runId': event['runId'], 'agent': 'codex'}
    daemons.enqueue_command('node', start)
    daemons.enqueue_command('node', cancel)
    received = daemons.take_queued_commands('node', admit_runs=False)
    assert [item['id'] for item in received] == [cancel['id']]
    assert daemons.get_command(start['id'])['status'] == 'queued'


def test_batch_replay_preserves_each_report_identity(tmp_path, monkeypatch):
    from dataclasses import replace
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app
    registry, _, event = fixture(tmp_path)
    app = create_app(str(tmp_path / 'app'))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    reports = []
    for sequence in range(3):
        body = json.dumps({**event, 'sequence': sequence})
        reports.append({'id': str(sequence) * 64, 'digest': sha256(body.encode()).hexdigest(), 'body': body})
    bodies = {report["body"] for report in reports}
    decoded = []
    loads = json.loads

    def count_report_decodes(value, *args, **kwargs):
        if isinstance(value, str) and value in bodies:
            decoded.append(value)
        return loads(value, *args, **kwargs)

    monkeypatch.setattr(json, "loads", count_report_decodes)
    response = client.post('/api/v1/daemon-nodes/node/reports', headers={'Authorization': 'Bearer secret'}, json={'reports': reports})
    assert response.status_code == 200, response.text
    assert response.json()['receipts'] == [{'id': report['id'], 'digest': report['digest'], 'status': 200} for report in reports]
    assert decoded == [report["body"] for report in reports]


def test_batch_drops_raw_report_bodies_before_store_io(tmp_path, monkeypatch):
    import json
    from dataclasses import replace

    from fastapi.testclient import TestClient
    from relay.api.computers import daemon_reports
    from relay.app import create_app

    registry, _, event = fixture(tmp_path)
    body = json.dumps(event)
    report = {"id": "1" * 64, "digest": sha256(body.encode()).hexdigest(), "body": body}
    envelope = {"reports": [report.copy()]}
    app = create_app(tmp_path / "app")
    app.state.context = replace(app.state.context, registry=registry)
    read_receipts = registry.daemon_store.report_receipt_rows

    async def read_body(_request, **kwargs):
        return envelope

    def check_receipts(keys):
        assert all("body" not in value for value in envelope["reports"])
        return read_receipts(keys)

    monkeypatch.setattr(daemon_reports, "json_body", read_body)
    monkeypatch.setattr(registry.daemon_store, "report_receipt_rows", check_receipts)
    response = TestClient(app).post("/api/v1/daemon-nodes/node/reports", headers={"Authorization": "Bearer secret"})
    assert response.status_code == 200
    assert response.json()["receipts"] == [{"id": report["id"], "digest": report["digest"], "status": 200}]


def test_ingestion_service_restarts_independently_and_replays_reports(tmp_path, monkeypatch):
    import json

    from fastapi.testclient import TestClient
    from relay.app import create_app
    from store_fixtures import sqlite_url

    _, sessions, event = fixture(tmp_path)
    monkeypatch.setenv("RELAY_DATABASE_URL", sqlite_url(tmp_path))
    edge_secret = "a" * 64
    monkeypatch.setenv("RELAY_EDGE_SECRET", edge_secret)
    edge = {"X-Relay-Edge": edge_secret}
    authorized = {**edge, "Authorization": "Bearer secret"}
    api = TestClient(create_app(tmp_path, background_mode="external"))
    monkeypatch.setenv("RELAY_HTTP_ROLE", "daemon-ingest")
    report_url = "/api/v1/daemon-nodes/node/reports"
    auth_url = "/api/v1/auth/me"
    body = json.dumps(event)
    report = {"id": "1" * 64, "digest": sha256(body.encode()).hexdigest(), "body": body}
    payload = {"reports": [report]}
    expect_receipt = [{"id": report["id"], "digest": report["digest"], "status": 200}]

    with TestClient(create_app(tmp_path)) as ingest:
        assert ingest.get("/healthz").status_code == 200
        assert ingest.get(auth_url, headers=edge).status_code == 404
        assert ingest.get("/api/openapi.json", headers=edge).status_code == 404
        assert ingest.get("/api/v1/daemon-nodes/node/commands", headers=authorized).status_code == 404
        assert ingest.post(report_url, json=payload).status_code == 403
        assert ingest.post(report_url, headers=edge, json=payload).status_code == 401
        assert ingest.post(report_url, headers=authorized, json=payload).json()["receipts"] == expect_receipt

    assert api.get(auth_url, headers=edge).status_code == 401
    with TestClient(create_app(tmp_path)) as ingest:
        assert ingest.post(report_url, headers=authorized, json=payload).json()["receipts"] == expect_receipt
        raw = json.dumps({**event, "text": "after restart", "sequence": 1})
        headers = {
            **authorized, "Content-Type": "application/json",
            "X-Relay-Report-Id": "2" * 64, "X-Relay-Report-Digest": sha256(raw.encode()).hexdigest(),
        }
        result = ingest.post("/api/v1/daemon-nodes/node/events", headers=headers, content=raw)
        assert result.status_code == 200, result.text
        assert result.headers["X-Relay-Report-Id"] == "2" * 64
    assert [e["text"] for e in sessions.get_session(event["sessionId"])["events"]
            if e["type"] == "agent.output"] == ["hello", "after restart"]


@pytest.mark.parametrize("concurrency", [1, 2])
def test_ingestion_rejects_overflow_before_starting_more_report_work(tmp_path, monkeypatch, concurrency):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from fastapi.testclient import TestClient
    from relay.app import create_app
    from store_fixtures import sqlite_url

    fixture(tmp_path)
    monkeypatch.setenv("RELAY_DATABASE_URL", sqlite_url(tmp_path))
    monkeypatch.setenv("RELAY_EDGE_SECRET", "a" * 64)
    monkeypatch.setenv("RELAY_HTTP_ROLE", "daemon-ingest")
    monkeypatch.setenv("RELAY_DAEMON_INGEST_CONCURRENCY", str(concurrency))
    app = create_app(tmp_path)
    started = Event()
    resume = Event()
    authorize = app.state.context.registry.assert_node_event_authorized

    def hold_node(node_id, token):
        if node_id == "node" and not resume.is_set():
            started.set()
            assert resume.wait(10)
        authorize(node_id, token)

    monkeypatch.setattr(app.state.context.registry, "assert_node_event_authorized", hold_node)
    headers = {"X-Relay-Edge": "a" * 64, "Authorization": "Bearer secret"}
    reports = "/api/v1/daemon-nodes/node/reports"
    with TestClient(app) as ingest, ThreadPoolExecutor(max_workers=1) as executor:
        first = executor.submit(ingest.post, reports, headers=headers, json={})
        try:
            assert started.wait(10)
            blocked = ingest.post("/api/v1/daemon-nodes/node/events", headers=headers, json={})
            assert (blocked.status_code, blocked.headers["Retry-After"]) == (503, "1")
            other = ingest.post("/api/v1/daemon-nodes/other/reports", headers=headers, json={})
            assert other.status_code == (503 if concurrency == 1 else 404)
            assert ingest.get("/healthz").status_code == 200
        finally:
            resume.set()
        assert first.result(timeout=10).status_code == 400
        assert ingest.post(reports, headers=headers, json={}).status_code == 400


def test_lost_poll_response_redelivers_the_same_start_fence_until_acknowledged(tmp_path, monkeypatch):
    from datetime import datetime, timedelta
    from relay.persistence.daemon import delivery_recovery

    registry, _, event = fixture(tmp_path)
    daemons = registry.daemon_store
    first = daemons.get_command(event['commandId'])
    clock = datetime.fromisoformat(first['dispatchedAt'])
    monkeypatch.setattr(delivery_recovery, 'now_iso', lambda: clock.isoformat())
    assert daemons.recover_start_deliveries('node', limit=10, lease_seconds=60) == []
    clock += timedelta(seconds=6)
    recovered = daemons.recover_start_deliveries('node', limit=10, lease_seconds=60)
    assert [item['id'] for item in recovered] == [event['commandId']]
    assert recovered[0]['leaseId'] == first['leaseId']
    assert recovered[0]['attempt'] == first['attempt']
    assert daemons.recover_start_deliveries('node', limit=10, lease_seconds=60) == []
    daemons.renew_command_leases('node', [(event['commandId'], first['leaseId'])])
    clock += timedelta(seconds=6)
    assert daemons.recover_start_deliveries('node', limit=10, lease_seconds=60) == []


@pytest.mark.parametrize('failure', [RuntimeError, ValueError, TypeError, KeyError])
def test_failed_replay_group_rolls_back_and_does_not_starve_another_run(tmp_path, monkeypatch, failure):
    import json
    from relay.api.computers.daemon_reports import _accept_batch
    registry, sessions, first = fixture(tmp_path)
    _, _, second = fixture(tmp_path)
    original = registry.handle_durable_report
    def fail_after_ingest(node_id, event, token, report_id, digest, stream=None):
        original(node_id, event, token, report_id, digest, stream)
        if event['commandId'] == first['commandId']:
            raise failure('injected failure before group commit')
    monkeypatch.setattr(registry, 'handle_durable_report', fail_after_ingest)
    reports = []
    for index, event in enumerate((first, second)):
        body = json.dumps(event)
        reports.append({'id': str(index) * 64, 'digest': sha256(body.encode()).hexdigest(), 'body': body})
    receipts = _accept_batch(registry, 'node', 'secret', reports)
    assert [receipt['status'] for receipt in receipts] == [500, 200]
    assert not any(item['type'] == 'agent.output' for item in sessions.get_session(first['sessionId'])['events'])
    monkeypatch.setattr(registry, 'handle_durable_report', original)
    assert _accept_batch(registry, 'node', 'secret', reports)[0]['status'] == 200


@pytest.mark.parametrize('invalid, status, detail', [
    ({'agent': ''}, 400, 'requires commandId'),
    ({'leaseId': 'wrong'}, 409, 'ownership'),
])
def test_batch_rejection_includes_actionable_reason_without_acceptance(tmp_path, invalid, status, detail):
    import json
    from relay.api.computers.daemon_reports import _accept_batch
    registry, _, event = fixture(tmp_path)
    body = json.dumps({**event, **invalid})
    report = {'id': '0' * 64, 'digest': sha256(body.encode()).hexdigest(), 'body': body}
    [receipt] = _accept_batch(registry, 'node', 'secret', [report])
    assert receipt['status'] == status
    assert detail in receipt['detail']
    assert not registry.daemon_store.report_was_accepted('node', event['commandId'], report['id'], report['digest'])


@pytest.mark.parametrize("terminal_type", ["run.completed", "run.failed", "run.cancelled"])
def test_retention_preserves_pending_replay_then_prunes_after_final_sequence(tmp_path, terminal_type):
    registry, sessions, event = fixture(tmp_path)
    terminal = {key: value for key, value in event.items() if key not in ("stream", "sequence", "text", "replayed")}
    terminal.update(type=terminal_type, exitCode=0, lastOutputSequence=1)
    registry.handle_durable_report("node", terminal, "secret", "a" * 64, "b" * 64)
    for sequence in range(2):
        counts = registry.daemon_store.prune_terminal_records(0, 0)
        assert counts["commands"] == counts["runs"] == 0
        registry.handle_durable_report("node", {**event, "sequence": sequence}, "secret", str(sequence) * 64, "c" * 64)
    assert registry.daemon_store.prune_terminal_records(0, 0)["commands"] == 1
    assert len([item for item in sessions.get_session(event["sessionId"])["events"] if item["type"] == "agent.output"]) == 2


def test_legacy_durable_completion_without_watermark_remains_replayable(tmp_path):
    registry, _, event = fixture(tmp_path)
    terminal = {key: value for key, value in event.items() if key not in ("stream", "sequence", "text", "replayed")}
    registry.handle_durable_report("node", {**terminal, "type": "run.completed", "exitCode": 0}, "secret", "a" * 64, "b" * 64)
    assert registry.daemon_store.prune_terminal_records(0, 0)["commands"] == 0
    registry.handle_durable_report("node", event, "secret", "c" * 64, "d" * 64)


@pytest.mark.parametrize("wire", ["events", "reports"])
def test_rejected_verdict_reason_survives_http_ingestion(tmp_path, monkeypatch, wire):
    from dataclasses import replace
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app
    registry, _, event = fixture(tmp_path)
    captured = []
    original = registry._claim_and_advance_run_request
    def observe(terminal):
        captured.append(terminal)
        return original(terminal)
    monkeypatch.setattr(registry, "_claim_and_advance_run_request", observe)
    app = create_app(str(tmp_path / "app"))
    app.state.context = replace(app.state.context, registry=registry)
    terminal = {key: value for key, value in event.items() if key not in ("stream", "sequence", "text", "replayed")}
    terminal.update(type="run.completed", exitCode=0, roundResultRejected={"reason": "run_id_mismatch"}, lastOutputSequence=-1)
    raw = json.dumps(terminal)
    report_id, digest = "a" * 64, sha256(raw.encode()).hexdigest()
    headers = {"Authorization": "Bearer secret", "Content-Type": "application/json"}
    client = TestClient(app)
    if wire == "events":
        response = client.post("/api/v1/daemon-nodes/node/events", content=raw,
                               headers={**headers, "X-Relay-Report-Id": report_id, "X-Relay-Report-Digest": digest})
    else:
        response = client.post("/api/v1/daemon-nodes/node/reports", headers=headers,
                               json={"reports": [{"id": report_id, "digest": digest, "body": raw}]})
        assert response.json()["receipts"][0]["status"] == 200
    assert response.status_code == 200, response.text
    assert captured[0]["roundResultRejected"] == {"reason": "run_id_mismatch"}
    assert captured[0]["lastOutputSequence"] == -1
    assert registry.daemon_store.prune_terminal_records(0, 0)["commands"] == 1


@pytest.mark.parametrize("wire", ["events", "reports"])
@pytest.mark.parametrize("kind", ["terminal", "output"])
@pytest.mark.parametrize("delete_thread", [False, True])
def test_lost_acknowledgement_survives_command_pruning(tmp_path, wire, kind, delete_thread):
    import json
    from dataclasses import replace
    from fastapi.testclient import TestClient
    from relay.app import create_app
    from relay.persistence.tables.daemon_reports import report_receipts
    from sqlalchemy import select
    registry, sessions, output = fixture(tmp_path)
    terminal = {key: value for key, value in output.items() if key not in ("stream", "sequence", "text", "replayed")}
    terminal.update(type="run.completed", exitCode=0, lastOutputSequence=0)
    reports = []
    for index, event in enumerate((output, terminal)):
        raw = json.dumps(event)
        report_id = str(index) * 64
        digest = sha256(raw.encode()).hexdigest()
        registry.handle_durable_report("node", event, "secret", report_id, digest)
        reports.append({"id": report_id, "digest": digest, "body": raw})
    report = reports[1 if kind == "terminal" else 0]
    assert registry.daemon_store.prune_terminal_records(0, 0)["commands"] == 1
    with registry.daemon_store.engine.connect() as conn:
        assert conn.scalar(select(report_receipts.c.report_id).where(report_receipts.c.report_id == report["id"])) == report["id"]
    before = sessions.get_session(output["sessionId"])["events"]
    if delete_thread:
        sessions.delete_session(output["sessionId"])
    app = create_app(str(tmp_path / "app"))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    headers = {"Authorization": "Bearer secret", "Content-Type": "application/json"}
    if wire == "events":
        response = client.post("/api/v1/daemon-nodes/node/events", content=report["body"], headers={
            **headers, "X-Relay-Report-Id": report["id"], "X-Relay-Report-Digest": report["digest"]})
        assert response.status_code == 200, response.text
        assert response.headers["X-Relay-Report-Digest"] == report["digest"]
    else:
        response = client.post("/api/v1/daemon-nodes/node/reports", json={"reports": [report]}, headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["receipts"][0]["status"] == 200
    if not delete_thread:
        assert sessions.get_session(output["sessionId"])["events"] == before
    registry.register({"sandboxId": "other", "userId": registry.get("node")["userId"], "token": "other-secret",
                       "workspacePath": "/other", "protocolVersion": 2, "supportedAgents": ["codex"]})
    with pytest.raises(CommandEventMismatchError):
        registry.handle_durable_report("other", output, "other-secret", report["id"], report["digest"])
    with pytest.raises(CommandEventMismatchError):
        registry.handle_durable_report("node", output, "secret", "e" * 64, report["digest"])
    with pytest.raises(CommandEventMismatchError):
        registry.handle_durable_report("node", output if kind == "output" else terminal,
                                       "secret", report["id"], "f" * 64)
    with pytest.raises(PermissionError):
        registry.handle_durable_report("node", output, "wrong", report["id"], report["digest"])


@pytest.mark.parametrize('terminal', ['completed', 'failed'])
@pytest.mark.parametrize('durable', [False, True])
def test_cancellation_ack_after_exit_settles_stop_without_rewriting_outcome(tmp_path, terminal, durable):
    registry, sessions, output = fixture(tmp_path)
    event = {key: value for key, value in output.items()
             if key not in ('stream', 'sequence', 'text', 'replayed')}
    store = registry.daemon_store
    registry.handle_event('node', {**event, 'type': f'run.{terminal}', 'exitCode': 0, 'error': 'failed'}, 'secret')
    before = sessions.get_session(event['sessionId'])
    target_before = store.get_command(event['commandId'])
    cancel = {'id': new_database_id(), 'type': 'run.cancel',
              'commandId': event['commandId'], 'sessionId': event['sessionId'],
              'runId': event['runId'], 'agent': event['agent'], 'reason': 'stop',
              'targetLeaseId': event['leaseId']}
    store.enqueue_command('node', cancel)
    store.take_queued_commands('node')
    ack = {**event, 'type': 'run.cancelled', 'reason': 'not executing'}
    if durable:
        registry.handle_durable_report('node', ack, 'secret', 'a' * 64, 'b' * 64)
    else:
        registry.handle_event('node', ack, 'secret')
    assert store.get_command(cancel['id'])['status'] == 'completed'
    assert store.get_command(event['commandId']) == target_before
    assert sessions.get_session(event['sessionId']) == before
    store.prune_terminal_records(retention_seconds=0, per_node_limit=0)
    assert store.take_queued_commands('node') == []


def test_retention_preserves_exit_authority_until_stop_is_acknowledged(tmp_path):
    registry, _, output = fixture(tmp_path)
    store = registry.daemon_store
    event = {key: value for key, value in output.items()
             if key not in ('stream', 'sequence', 'text', 'replayed')}
    registry.handle_event('node', {**event, 'type': 'run.completed', 'exitCode': 0}, 'secret')
    cancel = {'id': new_database_id(), 'type': 'run.cancel',
              'commandId': event['commandId'], 'sessionId': event['sessionId'],
              'runId': event['runId'], 'agent': event['agent'], 'reason': 'stop',
              'targetLeaseId': event['leaseId']}
    store.enqueue_command('node', cancel)
    store.take_queued_commands('node')
    store.prune_terminal_records(retention_seconds=0, per_node_limit=0)
    assert store.get_command(event['commandId']) is not None
    registry.handle_durable_report('node', {**event, 'type': 'run.cancelled'}, 'secret', 'a' * 64, 'b' * 64)
    assert store.get_command(cancel['id'])['status'] == 'completed'
    store.prune_terminal_records(retention_seconds=0, per_node_limit=0)
    assert store.get_command(event['commandId']) is None


@pytest.mark.parametrize('terminal_type', ['run.completed', 'run.failed', 'run.cancelled'])
def test_retained_terminal_command_ack_survives_thread_deletion(tmp_path, terminal_type):
    registry, sessions, output = fixture(tmp_path)
    store = registry.daemon_store
    event = {key: value for key, value in output.items()
             if key not in ('stream', 'sequence', 'text', 'replayed')}
    registry.handle_event('node', {**event, 'type': terminal_type, 'exitCode': 0}, 'secret')
    target = store.get_command(event['commandId'])
    cancel = {'id': new_database_id(), 'type': 'run.cancel',
              'commandId': event['commandId'], 'sessionId': event['sessionId'],
              'runId': event['runId'], 'agent': event['agent'], 'reason': 'stop',
              'targetLeaseId': event['leaseId']}
    store.enqueue_command('node', cancel)
    store.take_queued_commands('node')
    sessions.delete_session(event['sessionId'])
    with pytest.raises(CommandEventMismatchError, match='ownership'):
        registry.handle_durable_report('node', {**event, 'type': 'run.cancelled', 'leaseId': 'wrong'}, 'secret', 'c' * 64, 'd' * 64)
    assert store.get_command(cancel['id'])['status'] == 'dispatched'
    registry.handle_durable_report('node', {**event, 'type': 'run.cancelled'}, 'secret', 'a' * 64, 'b' * 64)
    assert store.get_command(cancel['id'])['status'] == 'completed'
    assert store.report_was_accepted('node', event['commandId'], 'a' * 64, 'b' * 64)
    assert store.get_command(event['commandId']) == target


@pytest.mark.parametrize('stop_state', ['missing', 'queued', 'wrong_lease'])
def test_cancelled_command_ack_for_deleted_thread_requires_matching_stop(tmp_path, stop_state):
    registry, sessions, output = fixture(tmp_path)
    store = registry.daemon_store
    event = {key: value for key, value in output.items()
             if key not in ('stream', 'sequence', 'text', 'replayed')}
    event['type'] = 'run.cancelled'
    registry.handle_event('node', event, 'secret')
    if stop_state != 'missing':
        stop = {'id': new_database_id(), 'type': 'run.cancel', 'reason': 'stop',
                **{key: event[key] for key in ('commandId', 'sessionId', 'runId', 'agent')},
                'targetLeaseId': 'wrong' if stop_state == 'wrong_lease' else event['leaseId']}
        store.enqueue_command('node', stop)
        if stop_state == 'wrong_lease':
            store.take_queued_commands('node')
    sessions.delete_session(event['sessionId'])
    with pytest.raises(CommandEventMismatchError, match='Report thread no longer exists'):
        registry.handle_durable_report('node', event, 'secret', 'a' * 64, 'b' * 64)
    assert not store.report_was_accepted('node', event['commandId'], 'a' * 64, 'b' * 64)


def orphaned_stop(tmp_path, *, leased=True):
    registry, sessions, output = fixture(tmp_path)
    store = registry.daemon_store
    event = {key: value for key, value in output.items()
             if key not in ('stream', 'sequence', 'text', 'replayed')}
    registry.handle_event('node', {**event, 'type': 'run.completed', 'exitCode': 0}, 'secret')
    # Recreate historical data: retention already removed the target before
    # the still-live cancellation was acknowledged.
    store.prune_terminal_records(retention_seconds=0, per_node_limit=0)
    assert store.get_command(event['commandId']) is None
    if not leased:
        event.pop('leaseId')
    cancel = {'id': new_database_id(), 'type': 'run.cancel',
              'commandId': event['commandId'], 'sessionId': event['sessionId'],
              'runId': event['runId'], 'agent': event['agent'], 'reason': 'stop',
              **({'targetLeaseId': event['leaseId']} if leased else {})}
    store.enqueue_command('node', cancel)
    store.take_queued_commands('node')
    return registry, sessions, {**event, 'type': 'run.cancelled'}, cancel


@pytest.mark.parametrize('leased', [False, True])
def test_orphaned_stop_ack_is_accepted_from_cancellation_authority(tmp_path, leased):
    registry, sessions, event, cancel = orphaned_stop(tmp_path, leased=leased)
    before = sessions.get_session(event['sessionId'])
    registry.handle_durable_report('node', event, 'secret', 'a' * 64, 'b' * 64)
    store = registry.daemon_store
    assert store.get_command(cancel['id'])['status'] == 'completed'
    assert sessions.get_session(event['sessionId']) == before
    assert store.report_was_accepted('node', event['commandId'], 'a' * 64, 'b' * 64)
    store.prune_terminal_records(retention_seconds=0, per_node_limit=0)
    registry.handle_durable_report('node', event, 'secret', 'a' * 64, 'b' * 64)
    assert store.take_queued_commands('node') == []
    with pytest.raises(CommandEventMismatchError, match='different owner or payload'):
        registry.handle_durable_report('node', event, 'secret', 'a' * 64, 'c' * 64)


@pytest.mark.parametrize('field,value', [
    ('commandId', '00000000-0000-4000-8000-000000000001'),
    ('sessionId', '00000000-0000-4000-8000-000000000002'),
    ('runId', '00000000-0000-4000-8000-000000000003'),
    ('agent', 'claude'), ('leaseId', 'wrong-lease'), ('leaseId', None),
    ('type', 'run.completed'),
])
def test_orphan_recovery_refuses_reports_without_matching_stop_authority(tmp_path, field, value):
    registry, _, event, cancel = orphaned_stop(tmp_path)
    with pytest.raises(CommandEventMismatchError, match='unknown command'):
        registry.handle_durable_report('node', {**event, field: value}, 'secret', 'a' * 64, 'b' * 64)
    assert registry.daemon_store.get_command(cancel['id'])['status'] == 'dispatched'
    assert not registry.daemon_store.report_was_accepted('node', event['commandId'], 'a' * 64, 'b' * 64)


def test_orphan_recovery_requires_the_owning_node_and_valid_credentials(tmp_path):
    registry, _, event, cancel = orphaned_stop(tmp_path)
    registry.register({'sandboxId': 'other', 'userId': registry.get('node')['userId'], 'token': 'other-secret',
                       'workspacePath': '/other', 'protocolVersion': 2, 'supportedAgents': ['codex']})
    with pytest.raises(CommandEventMismatchError, match='unknown command'):
        registry.handle_durable_report('other', event, 'other-secret', 'a' * 64, 'b' * 64)
    with pytest.raises(PermissionError):
        registry.handle_durable_report('node', event, 'wrong', 'a' * 64, 'b' * 64)
    assert registry.daemon_store.get_command(cancel['id'])['status'] == 'dispatched'


def test_orphan_recovery_rolls_back_stop_and_receipt_together(tmp_path, monkeypatch):
    registry, _, event, cancel = orphaned_stop(tmp_path)
    store = registry.daemon_store
    original = store.mark_cancel_commands_completed
    def fail_after_settling(node_id, target_id):
        original(node_id, target_id)
        raise RuntimeError('interrupted before receipt')
    monkeypatch.setattr(store, 'mark_cancel_commands_completed', fail_after_settling)
    with pytest.raises(RuntimeError, match='interrupted'):
        registry.handle_durable_report('node', event, 'secret', 'a' * 64, 'b' * 64)
    assert store.get_command(cancel['id'])['status'] == 'dispatched'
    assert not store.report_was_accepted('node', event['commandId'], 'a' * 64, 'b' * 64)
    monkeypatch.setattr(store, 'mark_cancel_commands_completed', original)
    registry.handle_durable_report('node', event, 'secret', 'a' * 64, 'b' * 64)
    assert store.get_command(cancel['id'])['status'] == 'completed'


@pytest.mark.parametrize('wire', ['events', 'reports'])
def test_orphaned_stop_recovery_survives_thread_deletion_over_http(tmp_path, wire):
    from dataclasses import replace
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app
    registry, sessions, event, cancel = orphaned_stop(tmp_path, leased=False)
    sessions.delete_session(event['sessionId'])
    app = create_app(str(tmp_path / 'app'))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    raw = json.dumps(event)
    digest = sha256(raw.encode()).hexdigest()
    headers = {'Authorization': 'Bearer secret', 'Content-Type': 'application/json'}
    if wire == 'events':
        response = client.post('/api/v1/daemon-nodes/node/events', content=raw, headers={
            **headers, 'X-Relay-Report-Id': 'a' * 64, 'X-Relay-Report-Digest': digest})
        assert response.headers.get('X-Relay-Report-Digest') == digest, response.text
    else:
        response = client.post('/api/v1/daemon-nodes/node/reports', headers=headers,
                               json={'reports': [{'id': 'a' * 64, 'digest': digest, 'body': raw}]})
        assert response.json()['receipts'][0]['status'] == 200
    assert response.status_code == 200, response.text
    assert registry.daemon_store.get_command(cancel['id'])['status'] == 'completed'


@pytest.mark.parametrize('wire', ['events', 'reports'])
def test_unaccepted_output_for_missing_thread_is_terminal_conflict(tmp_path, wire):
    from dataclasses import replace
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app
    registry, sessions, event = fixture(tmp_path)
    sessions.delete_session(event['sessionId'])
    app = create_app(str(tmp_path / 'app'))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    raw = json.dumps(event)
    digest = sha256(raw.encode()).hexdigest()
    headers = {'Authorization': 'Bearer secret', 'Content-Type': 'application/json'}
    if wire == 'events':
        response = client.post('/api/v1/daemon-nodes/node/events', content=raw, headers={
            **headers, 'X-Relay-Report-Id': 'a' * 64, 'X-Relay-Report-Digest': digest})
        assert response.status_code == 409, response.text
    else:
        response = client.post('/api/v1/daemon-nodes/node/reports', headers=headers,
                               json={'reports': [{'id': 'a' * 64, 'digest': digest, 'body': raw}]})
        assert response.json()['receipts'][0]['status'] == 409
    assert not registry.daemon_store.report_was_accepted('node', event['commandId'], 'a' * 64, digest)


def _cancelled_with_newer_stop(tmp_path):
    import json

    registry, _, event = fixture(tmp_path)
    terminal = {key: value for key, value in event.items() if key not in ('stream', 'sequence', 'text', 'replayed')}
    cancelled = {**terminal, 'type': 'run.cancelled', 'reason': 'Stopped.'}
    registry.handle_durable_report('node', cancelled, 'secret', '1' * 64, sha256(json.dumps(cancelled).encode()).hexdigest())
    stop = {'id': new_database_id(), 'type': 'run.cancel', 'commandId': cancelled['commandId'],
            'targetLeaseId': cancelled['leaseId'], 'sessionId': cancelled['sessionId'],
            'runId': cancelled['runId'], 'agent': 'codex', 'reason': 'Stopped.'}
    registry.daemon_store.enqueue_command('node', stop)
    return registry, cancelled, stop


def test_a_replayed_cancel_report_settles_a_newer_stop_for_the_same_run(tmp_path):
    import json

    # The daemon answers a stop for a run it no longer executes by replaying
    # the cancellation under its original identity. Without settling the stop
    # here, it is leased, expires, and is redelivered forever.
    registry, cancelled, stop = _cancelled_with_newer_stop(tmp_path)
    registry.handle_durable_report('node', cancelled, 'secret', '1' * 64, sha256(json.dumps(cancelled).encode()).hexdigest())
    assert registry.daemon_store.get_command(stop['id'])['status'] == 'completed'
    assert registry.daemon_store.take_queued_commands('node', lease_seconds=0) == []


def test_a_replayed_cancel_in_a_report_batch_settles_a_newer_stop(tmp_path):
    import json
    from relay.api.computers.daemon_reports import _accept_batch
    registry, cancelled, stop = _cancelled_with_newer_stop(tmp_path)
    body = json.dumps(cancelled)
    [receipt] = _accept_batch(registry, 'node', 'secret', [
        {'id': '1' * 64, 'digest': sha256(body.encode()).hexdigest(), 'body': body},
    ])
    assert receipt['status'] == 200
    assert registry.daemon_store.get_command(stop['id'])['status'] == 'completed'


def test_stopping_a_run_that_already_ended_sends_no_stop(tmp_path):
    registry, cancelled, _stop = _cancelled_with_newer_stop(tmp_path)
    registry.daemon_store.mark_cancel_commands_completed('node', cancelled['commandId'])
    assert registry.cancel_active_run('node', cancelled['sessionId'], 'Stopped again.') is None
    assert registry.daemon_store.pending_commands_of_type('node', 'run.cancel') == []


def test_new_output_reports_share_receipt_and_command_access(tmp_path):
    import json
    from sqlalchemy import event as sql_event
    from relay.api.computers.daemon_reports import _accept_batch

    registry, sessions, output = fixture(tmp_path)
    reports = []
    for sequence in range(16):
        body = json.dumps({**output, "sequence": sequence})
        reports.append({"id": f"{sequence:064x}", "digest": sha256(body.encode()).hexdigest(), "body": body})
    statements = []

    def count(_conn, _cursor, statement, *_args):
        statements.append(statement)

    engine = registry.daemon_store.engine
    conflicting_body = json.dumps({**output, "text": "Different payload"})
    conflict = {**reports[0], "body": conflicting_body, "digest": sha256(conflicting_body.encode()).hexdigest()}
    sql_event.listen(engine, "before_cursor_execute", count)
    try:
        receipts = _accept_batch(registry, "node", "secret", [reports[0], conflict, *reports[1:], reports[0]])
    finally:
        sql_event.remove(engine, "before_cursor_execute", count)
    assert [item["status"] for item in receipts] == [200, 409, *([200] * 16)]
    assert len([item for item in sessions.get_session(output["sessionId"])["events"]
                if item["type"] == "agent.output"]) == 16
    assert sum("FROM daemon_report_receipts" in statement for statement in statements) <= 2
    assert sum("FROM daemon_commands" in statement for statement in statements) <= 2
    assert sum(statement.startswith("UPDATE daemon_commands SET command=") for statement in statements) == 1


@pytest.mark.parametrize("wire", ["events", "reports"])
@pytest.mark.parametrize("prune", [False, True])
def test_receipt_retires_only_with_matching_generation_and_computer(tmp_path, wire, prune):
    import json
    from dataclasses import replace

    from fastapi.testclient import TestClient
    from relay.app import create_app

    registry, _, output = fixture(tmp_path)
    event = {
        **{key: value for key, value in output.items() if key not in ("stream", "sequence", "text", "replayed")},
        "type": "run.cancelled", "reason": "Stopped.", "lastOutputSequence": -1,
    }
    registry.register({"sandboxId": "other", "token": "other-secret", "workspacePath": "/other",
                       "protocolVersion": 2, "supportedAgents": ["codex"]})
    app = create_app(str(tmp_path / "app"))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    reports_url = "/api/v1/daemon-nodes/node/reports"
    body = json.dumps(event)
    report = {"body": body, "id": "a" * 64, "digest": sha256(body.encode()).hexdigest()}
    auth = {"Authorization": "Bearer secret"}

    def accept():
        headers = {**auth, "X-Relay-Receipt-Release": "1"}
        if wire == "events":
            response = client.post(reports_url.replace("/reports", "/events"), content=body, headers={
                **headers, "Content-Type": "application/json", "X-Relay-Report-Id": report["id"],
                "X-Relay-Report-Digest": report["digest"],
            })
            assert response.status_code == 200, response.text
            return response.headers["X-Relay-Receipt-Token"]
        response = client.post(reports_url, json={"reports": [report]}, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()["receipts"][0]["releaseToken"]

    if prune:
        # Simulate a receipt accepted by a pre-upgrade backend. The first
        # verified retry through the new protocol gives it a generation.
        from relay.persistence.tables.daemon_reports import report_receipts
        from sqlalchemy import update

        registry.handle_durable_report("node", event, "secret", report["id"], report["digest"])
        with registry.daemon_store.engine.begin() as conn:
            conn.execute(update(report_receipts).where(report_receipts.c.report_id == report["id"])
                         .values(release_token=None))

    generation = accept()
    assert accept() == generation
    release = {"commandId": event["commandId"], "id": report["id"], "token": generation}

    def release_at(url, release, headers):
        response = client.post(url, json={"releases": [release]}, headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["released"] is True

    release_at(reports_url.replace("/node/", "/other/"), release, {"Authorization": "Bearer other-secret"})
    release_at(reports_url, {**release, "token": new_database_id()}, auth)
    assert accept() == generation
    if prune:
        assert registry.daemon_store.prune_terminal_records(0, 0)["commands"] == 1
        assert accept() == generation  # The original acknowledgement may have been lost.
    release_at(reports_url, release, auth)
    assert not registry.daemon_store.report_was_accepted("node", event["commandId"], report["id"], report["digest"])
    stop = {"id": new_database_id(), "type": "run.cancel", "commandId": event["commandId"],
            "targetLeaseId": event["leaseId"], "sessionId": event["sessionId"],
            "runId": event["runId"], "agent": event["agent"], "reason": "Stopped again."}
    registry.daemon_store.enqueue_command("node", stop)
    assert [command["id"] for command in registry.daemon_store.take_queued_commands("node")] == [stop["id"]]
    second = accept()
    assert registry.daemon_store.get_command(stop["id"])["status"] == "completed"
    assert second != generation
    release_at(reports_url, release, auth)
    assert accept() == second


@pytest.fixture
def ingest_app(tmp_path, monkeypatch):
    from relay.app import create_app
    from store_fixtures import sqlite_url

    fixture(tmp_path)
    monkeypatch.setenv("RELAY_DATABASE_URL", sqlite_url(tmp_path))
    monkeypatch.setenv("RELAY_EDGE_SECRET", "a" * 64)
    monkeypatch.setenv("RELAY_HTTP_ROLE", "daemon-ingest")
    return create_app(tmp_path)


@pytest.mark.parametrize("endpoint", ["events", "reports"])
def test_ingest_stalled_upload_releases_slot(ingest_app, monkeypatch, endpoint):
    import asyncio

    import httpx

    monkeypatch.setattr("relay.bootstrap.daemon_ingest._BODY_TIMEOUT_SECONDS", 0.02)
    url = f"/api/v1/daemon-nodes/node/{endpoint}"
    headers = {"X-Relay-Edge": "a" * 64, "Authorization": "Bearer secret", "Content-Type": "application/json"}

    async def stalled():
        yield b"{"
        await asyncio.sleep(0.1)
        yield b"}"

    async def scenario():
        transport = httpx.ASGITransport(app=ingest_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test", headers=headers) as client:
            response = await client.post(url, content=stalled())
            assert response.status_code == 503
            assert response.headers["retry-after"] == "1"
            assert response.headers["cache-control"] == "no-store"
            assert (await client.post(url, json={})).status_code == 400

    asyncio.run(scenario())


@pytest.mark.parametrize("with_report", [False, True])
def test_ingest_rechecks_credentials_before_releasing_receipts(ingest_app, monkeypatch, with_report):
    from unittest.mock import Mock

    from fastapi.testclient import TestClient

    registry = ingest_app.state.context.registry
    monkeypatch.setattr(registry, "assert_node_event_authorized", Mock(side_effect=[None, PermissionError()]))
    release = Mock()
    monkeypatch.setattr(registry.daemon_store, "release_report_receipts", release)
    payload = {"releases": [{"commandId": new_database_id(), "id": "a" * 64, "token": new_database_id()}]}
    if with_report:
        payload["reports"] = [{"body": "{}", "id": "b" * 64, "digest": sha256(b"{}").hexdigest()}]
    with TestClient(ingest_app) as client:
        response = client.post("/api/v1/daemon-nodes/node/reports", json=payload,
                               headers={"X-Relay-Edge": "a" * 64, "Authorization": "Bearer secret"})
        assert response.status_code == 401
        release.assert_not_called()


def test_ingest_rejects_malformed_json_without_releasing_receipts(ingest_app, monkeypatch):
    import json
    from unittest.mock import Mock

    from fastapi.testclient import TestClient

    release = Mock()
    monkeypatch.setattr(ingest_app.state.context.registry.daemon_store, "release_report_receipts", release)
    url = "/api/v1/daemon-nodes/node/reports"
    headers = {"X-Relay-Edge": "a" * 64, "Authorization": "Bearer secret", "Content-Type": "application/json"}
    deep = "[" * 5000 + "]" * 5000
    with TestClient(ingest_app) as client:
        for content in (b'{"reports":"\xff"}', '{"reports":' + deep + '}'):
            assert client.post(url, headers=headers, content=content).status_code == 400
        for body in (deep, "\ud800"):
            report = {"id": "b" * 64, "digest": sha256(body.encode(errors="replace")).hexdigest(), "body": body}
            payload = {"reports": [report], "releases": [
                {"commandId": new_database_id(), "id": "a" * 64, "token": new_database_id()},
            ]}
            assert client.post(url, headers=headers, content=json.dumps(payload)).status_code == 400
        release.assert_not_called()


def test_output_retention_waits_for_replay_then_scrubs_terminal_copy(tmp_path):
    from datetime import UTC, datetime, timedelta

    from relay.persistence.events import relay_event

    registry, sessions, event = fixture(tmp_path)
    sid = event["sessionId"]
    run = {"runId": event["runId"], "agent": "codex"}
    log = '{"type":"reasoning","text":"private"}\n{"type":"agent_message","text":"reply"}'
    terminal = {key: value for key, value in event.items() if key not in ("stream", "sequence", "text", "replayed")}
    terminal.update(type="run.completed", exitCode=0, lastOutputSequence=0, agentLog=log)
    sessions.append_event(sid, relay_event("agent.started", sid, run))
    registry.handle_durable_report("node", terminal, "secret", "a" * 64, "b" * 64)
    sessions.append_event(sid, relay_event("agent.completed", sid, {
        **run, "status": "completed", "exitCode": 0, "agentLog": log,
    }))
    cutoff = datetime.now(UTC) + timedelta(seconds=10)
    assert sessions.compact_completed_run_output(older_than=cutoff) == 0
    assert "private" in str(sessions.get_session(sid))
    output = {**event, "text": log}
    registry.handle_durable_report("node", output, "secret", "c" * 64, "d" * 64)
    sequences = sessions.run_output_sequences(sid, run["runId"])
    for _ in range(2):
        sessions.compact_completed_run_output(older_than=cutoff)
    registry.handle_durable_report("node", output, "secret", "c" * 64, "d" * 64)
    assert sessions.run_output_sequences(sid, run["runId"]) == sequences == {"stdout": 0}
    assert "private" not in str(sessions.get_session(sid))
    command = registry.daemon_store.get_command(event["commandId"])["command"]
    assert "private" not in str(command)
    assert "reply" in command["_terminalEvent"]["agentLog"]


def test_same_node_can_finish_while_next_upload_waits():
    import asyncio
    from relay.bootstrap.daemon_ingest import DaemonIngestMiddleware

    async def exercise():
        started = asyncio.Event()
        release = asyncio.Event()
        processed = []

        async def app(scope, receive, send):
            processed.append(scope["label"])
            started.set()
            await release.wait()

        async def refuse(message):
            raise AssertionError("A brief handover must not require a retry")

        ingest = DaemonIngestMiddleware(app, concurrency=1)
        scope = {"type": "http", "method": "POST", "path": "/api/v1/daemon-nodes/node/events"}
        first = asyncio.create_task(ingest({**scope, "label": 1}, None, refuse))
        await started.wait()
        second = asyncio.create_task(ingest({**scope, "label": 2}, None, refuse))
        await asyncio.sleep(0)
        assert processed == [1]
        release.set()
        await asyncio.gather(first, second)
        assert processed == [1, 2]

    asyncio.run(exercise())


def test_gzip_ingest_keeps_receipt_identity_and_limits_expansion(tmp_path):
    from dataclasses import replace
    import gzip
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app

    registry, _, event = fixture(tmp_path)
    app = create_app(str(tmp_path / "app"))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    url = "/api/v1/daemon-nodes/node/events"
    body = json.dumps(event).encode()
    headers = {"Authorization": "Bearer secret", "Content-Type": "application/json", "Content-Encoding": "gzip",
               "X-Relay-Report-Id": "a" * 64, "X-Relay-Report-Digest": sha256(body).hexdigest()}
    response = client.post(url, headers=headers, content=gzip.compress(body))
    assert response.status_code == 200, response.text
    assert response.headers["X-Relay-Report-Digest"] == headers["X-Relay-Report-Digest"]
    for invalid in (b"bad", gzip.compress(body)[:-2], gzip.compress(body) * 2):
        assert client.post(url, headers=headers, content=invalid).status_code == 400
    too_big = b" " * (app.state.context.settings.max_json_body_bytes + 1)
    assert client.post(url, headers=headers, content=gzip.compress(too_big)).status_code == 413


def test_ordinary_json_routes_cannot_opt_into_daemon_decompression():
    import gzip
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from relay.api.bodies import JsonBodyDep

    app = FastAPI()
    app.state.context = SimpleNamespace(settings=SimpleNamespace(max_json_body_bytes=1024))

    async def echo(body: JsonBodyDep):
        return body

    app.post("/echo")(echo)
    response = TestClient(app).post(
        "/echo?report_upload=true", content=gzip.compress(b'{"value":123}'),
        headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert response.status_code == 400


def test_preview_reuse_is_scoped_bounded_and_preserves_receipt(tmp_path):
    from dataclasses import replace
    import gzip
    import json
    from fastapi.testclient import TestClient
    from relay.app import create_app

    registry, _, event = fixture(tmp_path)
    app = create_app(str(tmp_path / "app"))
    app.state.context = replace(app.state.context, registry=registry)
    client = TestClient(app)
    url = "/api/v1/daemon-nodes/node/events"
    content = "abcd" * 4096
    file = {"relativePath": "output/a.png", "title": "a.png", "bytes": 12288,
            "contentType": "image/png", "contentBase64": content}
    scope = {k: event[k] for k in ("commandId", "leaseId", "agent", "sessionId", "runId")}
    preview = {**scope, "type": "run.files", "previewRevision": 1, "generatedFiles": [file]}
    headers = {"Authorization": "Bearer secret", "Content-Type": "application/json", "X-Relay-Preview": "offer"}
    response = client.post(url, headers=headers, json=preview)
    assert response.status_code == 200, response.text
    assert response.headers["X-Relay-Preview"] == "accepted"
    terminal = {**scope, "type": "run.completed", "exitCode": 0, "agentLog": "done ✅", "generatedFiles": [file]}
    body = json.dumps(terminal, ensure_ascii=False, separators=(",", ":")).encode()
    ref = b"@" + sha256(content.encode()).hexdigest().encode()
    compact = body.replace(content.encode(), ref)
    headers.update({"X-Relay-Report-Id": "a" * 64, "X-Relay-Report-Digest": sha256(body).hexdigest(),
                    "X-Relay-Preview": "references", "Content-Encoding": "gzip"})
    denied = client.post(url, headers={**headers, "Authorization": "Bearer wrong"}, content=gzip.compress(compact))
    assert denied.status_code == 401
    miss = compact.replace(scope["leaseId"].encode(), b"another")
    assert client.post(url, headers=headers, content=gzip.compress(miss)).status_code == 412
    ctx = app.state.context
    app.state.context = replace(ctx, settings=replace(ctx.settings, max_json_body_bytes=len(body) - 1))
    assert client.post(url, headers=headers, content=gzip.compress(compact)).status_code == 413
    app.state.context = ctx
    assert client.post(url, headers=headers, content=gzip.compress(compact.replace(b"done", b"edit"))).status_code == 400
    response = client.post(url, headers=headers, content=gzip.compress(compact))
    assert response.status_code == 200, response.text
    assert response.headers["X-Relay-Report-Digest"] == headers["X-Relay-Report-Digest"]
    del headers["X-Relay-Preview"]
    assert client.post(url, headers=headers, content=gzip.compress(body)).status_code == 200


def test_preview_dictionary_limits_size_age_and_scope(monkeypatch):
    import json
    from fastapi import HTTPException
    from relay.api.computers import preview_content

    now = 1.0
    monkeypatch.setattr(preview_content, "monotonic", lambda: now)
    monkeypatch.setattr(preview_content, "_LIMIT", 4096)
    cache = preview_content.PreviewContent()
    scope = {"commandId": "c", "leaseId": "l", "sessionId": "s", "runId": "r"}

    def offer(text):
        assert cache.remember("node", {**scope, "generatedFiles": [{"contentBase64": text}]})
        file = {"contentBase64": "@" + sha256(text.encode()).hexdigest()}
        return bytearray(json.dumps({**scope, "type": "run.failed", "generatedFiles": [file]},
                                    separators=(",", ":")).encode())

    first = offer("a" * 4096)
    second = offer("b" * 4096)
    assert b"b" * 4096 in cache.expand("node", second, 8192)
    for node, raw in [("other", second), ("node", first), ("node", second.replace(b'"s"', b'"other"'))]:
        with pytest.raises(HTTPException) as miss:
            cache.expand(node, raw, 8192)
        assert miss.value.status_code == 412
    now += 601
    with pytest.raises(HTTPException) as expired:
        cache.expand("node", second, 8192)
    assert expired.value.status_code == 412
