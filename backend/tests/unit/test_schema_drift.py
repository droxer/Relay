"""The migrated schema and the declared schema must not drift apart.

Relay builds its schema two different ways: production runs Alembic against
Postgres, while SQLite tests call ``metadata.create_all``. When the two disagree,
tests exercise constraints that production does not have (or vice versa), so a
real uniqueness or concurrency bug can pass CI. That is not hypothetical — the
``(agent_id, sequence)`` uniqueness on ``agent_events`` existed in the migration
and not in the metadata.

This test migrates a scratch Postgres schema to head and diffs it against
``relay.persistence.schema.metadata``. It needs a live Postgres because the
migration chain is Postgres-only (pgcrypto, jsonb, ``USING`` casts), so it skips
when one is not reachable.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from relay.persistence.daemon.store import DatabaseDaemonStore
from relay.persistence.schema import metadata
from relay.persistence.session.store import DatabaseSessionStore
from relay.tasks.deletion import task_has_active_linked_session
from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.exc import SQLAlchemyError
from datetime import UTC, datetime, timedelta

BACKEND_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = BACKEND_ROOT.parent
DEFAULT_URL = "postgresql+psycopg://relay:relay@localhost:5432/relay"

pytestmark = pytest.mark.postgres


def _database_url() -> str:
    return os.environ.get("RELAY_TEST_DATABASE_URL") or DEFAULT_URL


def _postgres_available(url: str) -> bool:
    try:
        engine = create_engine(url)
        with engine.connect() as connection:
            connection.execute(text("select 1"))
        engine.dispose()
    except SQLAlchemyError:
        return False
    return True


@pytest.fixture
def migrated_schema(monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[str, str]]:
    """Migrate to head inside a throwaway schema, then drop it."""
    base_url = _database_url()
    if not _postgres_available(base_url):
        pytest.skip(f"no Postgres reachable at {base_url}")

    schema = f"drift_{uuid.uuid4().hex[:12]}"
    admin = create_engine(base_url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))

    # Alembic emits unqualified DDL, so search_path decides where it lands.
    scoped_url = f"{base_url}?options=-csearch_path%3D{schema}"
    monkeypatch.setenv("RELAY_DATABASE_URL", scoped_url)
    try:
        # env.py reads RELAY_DATABASE_URL first; the url cannot go through
        # alembic.ini because configparser interpolates the '%' escapes.
        config = Config(str(REPO_ROOT / "backend" / "alembic.ini"))
        config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
        command.upgrade(config, "head")
        yield scoped_url, schema
    finally:
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()


def _significant(diff: Any) -> bool:
    """Drop diffs that reflect reflection limits rather than real drift."""
    kind = diff[0] if isinstance(diff, tuple) else None
    if kind in {"add_table", "remove_table"}:
        name = getattr(diff[1], "name", diff[1])
        return name != "alembic_version"
    # Server-side defaults are set by migrations for backfill purposes and
    # deliberately dropped from the declared metadata.
    return kind not in {"modify_default", "modify_comment"}


def test_postgres_daemon_event_retention_skips_old_registration_pages(migrated_schema):
    url, _ = migrated_schema
    store = DatabaseDaemonStore(url)
    try:
        with store.engine.begin() as conn:
            conn.execute(text("""
                INSERT INTO daemon_events (id, type, timestamp, payload)
                SELECT gen_random_uuid(),
                    CASE WHEN n < 1800 THEN 'daemon.node.registered' ELSE 'daemon.command.started' END,
                    now() - CASE WHEN n < 1800 THEN interval '100 days' ELSE interval '1 day' END,
                    jsonb_build_object('data', repeat(md5(n::text), 50))
                FROM generate_series(1, 2000) AS seed(n)
            """))
            conn.execute(text("ANALYZE daemon_events"))

        statements = []

        def capture(_conn, _cursor, sql, parameters, _context, _many):
            if sql.startswith("DELETE FROM daemon_events "):
                statements.append((sql, parameters))

        event.listen(store.engine, "before_cursor_execute", capture)
        try:
            assert store.prune_terminal_records(7 * 86400, 500)["events"] == 0
        finally:
            event.remove(store.engine, "before_cursor_execute", capture)

        [(sql, parameters)] = statements
        with store.engine.connect() as conn:
            plan = conn.exec_driver_sql("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, parameters).scalar_one()[0]["Plan"]
        assert plan["Shared Hit Blocks"] + plan["Shared Read Blocks"] < 30
    finally:
        store.engine.dispose()


def test_migrated_schema_matches_declared_metadata(
    migrated_schema: tuple[str, str],
) -> None:
    url, schema = migrated_schema
    engine = create_engine(url)
    try:
        with engine.connect() as connection:
            context = MigrationContext.configure(
                connection,
                opts={
                    "target_metadata": metadata,
                    "compare_type": True,
                    "include_schemas": False,
                    "version_table_schema": schema,
                },
            )
            diffs = [
                diff for diff in compare_metadata(context, metadata) if _significant(diff)
            ]
    finally:
        engine.dispose()

    assert diffs == [], "schema drift:\n" + "\n".join(str(diff) for diff in diffs)


def test_project_thread_substring_indexes_are_installed(migrated_schema):
    url, schema = migrated_schema
    engine = create_engine(url)
    try:
        with engine.connect() as connection:
            definitions = dict(connection.execute(text("""
                SELECT indexname, indexdef FROM pg_indexes
                WHERE schemaname = :schema AND tablename = 'sessions' AND indexdef LIKE '%gin_trgm_ops%'
            """), {"schema": schema}).tuples().all())
    finally:
        engine.dispose()
    assert set(definitions) == {"ix_sessions_project_title_trgm", "ix_sessions_project_goal_trgm"}
    assert all("USING gin" in sql and "WHERE (project_id IS NOT NULL)" in sql for sql in definitions.values())


def test_dangling_legacy_session_id_is_treated_as_missing(
    migrated_schema: tuple[str, str],
) -> None:
    url, _schema = migrated_schema
    store = DatabaseSessionStore(url)

    with pytest.raises(KeyError, match="ses_legacy"):
        store.get_session("ses_legacy")

    assert not task_has_active_linked_session(
        store,
        {"linkedSessionIds": ["ses_legacy"]},
    )


def test_empty_project_migration_preserves_data_and_guards_downgrade(
    migrated_schema: tuple[str, str],
) -> None:
    from relay.persistence.agent.store import DatabaseAgentStore
    from relay.persistence.project.store import DatabaseProjectStore
    from relay.security.auth import DatabaseAccountAuthStore

    url, _schema = migrated_schema
    owner = DatabaseAccountAuthStore(url).create_account(
        "project-owner", "kestrel-vault-7719", user_id="project-owner", email="project-owner@example.com"
    )["userId"]
    store = DatabaseProjectStore(url)
    project = store.create_project(owner, {
        "name": "New project", "computerId": "device:review", "members": [],
    })
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    with pytest.raises(RuntimeError, match="assign their lead agents first"):
        command.downgrade(config, "20260908_0066")
    command.upgrade(config, "head")
    assert store.get_project(project["id"]) == project

    agent = DatabaseAgentStore(url).create_agent(owner, {
        "displayName": "Lead", "executorKind": "codex", "defaultRole": "planner",
    })
    populated = store.update_project(project["id"], {
        "botAgentId": agent["id"],
        "members": [{
            "agentId": agent["id"], "role": "planner",
            "responsibilities": "Plan",
        }],
    }, expected_version=1)
    command.downgrade(config, "20260908_0066")
    command.upgrade(config, "head")
    assert store.get_project(project["id"]) == populated


@pytest.mark.parametrize("scoped", [False, True])
def test_postgres_wip_admission_is_atomic_across_store_instances(migrated_schema, monkeypatch, scoped):
    from concurrent.futures import ThreadPoolExecutor

    from relay.persistence.events import relay_task_event
    from relay.persistence.task.store import DatabaseTaskStore
    from relay.security.auth import DatabaseAccountAuthStore

    monkeypatch.setenv('RELAY_TASK_WIP_LIMIT', '1')
    url, _schema = migrated_schema
    owner = DatabaseAccountAuthStore(url).create_account(
        'wip-owner', 'test-wip-password', user_id='wip-owner', email=f"{'wip-owner'}@example.com",
    )['userId']
    store = DatabaseTaskStore(url)
    tasks = [store.create_task({'title': str(i), 'ownerUserId': owner}) for i in range(4)]

    def attempt(task):
        try:
            from contextlib import nullcontext
            writer = DatabaseTaskStore(url)
            with writer.task_write_scope(task['id']) if scoped else nullcontext():
                writer.append_event(task['id'], relay_task_event(
                    'task.execution.claimed', task['id'], {'requestId': task['id'], 'expectedRevision': 0},
                ))
            return True
        except ValueError as error:
            assert 'task_wip_limit' in str(error)
            return False

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sum(pool.map(attempt, tasks)) == 1
    assert sum(bool(task.get('startedAt')) for task in store.list_tasks()) == 1


def test_postgres_task_admission_does_not_lock_other_users(migrated_schema):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from relay.persistence.events import relay_task_event
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    store = DatabaseTaskStore(url)
    first = store.create_task({"title": "First", "ownerUserId": str(uuid.uuid4())})
    second = store.create_task(
        {"title": "Second", "ownerUserId": str(uuid.uuid4())}
    )
    acquired, release = Event(), Event()

    def hold_first():
        with store.task_write_scope(first["id"]):
            store.append_event(
                first["id"],
                relay_task_event("task.status", first["id"], {"status": "running"}),
            )
            acquired.set()
            assert release.wait(10)

    with ThreadPoolExecutor(max_workers=2) as pool:
        held = pool.submit(hold_first)
        try:
            assert acquired.wait(5)
            other = pool.submit(
                store.append_event,
                second["id"],
                relay_task_event("task.status", second["id"], {"status": "running"}),
            )
            assert other.result(timeout=3)["status"] == "running"
        finally:
            release.set()
        held.result()


def test_postgres_performance_projections_and_queue_pages(migrated_schema):
    from relay.persistence.session.store import DatabaseSessionStore
    from relay.persistence.events import relay_event
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    owner = str(uuid.uuid4())
    sessions = DatabaseSessionStore(url)
    session = sessions.create_session(
        {"taskGoal": "Projection", "workspacePath": "/work", "ownerUserId": owner}
    )
    sessions.append_event(
        session["id"],
        relay_event("agent.started", session["id"], {"runId": "run", "agent": "codex"}),
    )
    for i in range(3):
        sessions.append_event(
            session["id"],
            relay_event(
                "artifact.created",
                session["id"],
                {
                    "artifact": {
                        "id": str(uuid.uuid4()),
                        "kind": "workspace_file",
                        "title": "file.txt",
                        "path": "/work/file.txt",
                        "createdAt": f"2026-09-17T00:00:0{i}.000Z",
                    }
                },
            ),
        )
    summary = sessions.list_session_summaries(owner_user_id=owner)[0]
    assert summary["runCount"] == 1 and summary["hasRunningAgent"]
    assert not summary["hasCompletedRun"]
    assert summary["artifactCount"] == 1
    artifacts = sessions.list_artifact_summaries(
        owner_user_id=owner, workspace_path="/work", limit=2
    )
    assert len(artifacts) == 1 and artifacts[0]["createdAt"].endswith("02.000Z")
    second_session = sessions.create_session({"taskGoal": "Other", "workspacePath": "/work"})
    for item in (session, second_session):
        sessions.append_event(item["id"], relay_event("session.queue", item["id"], {
            "queue": {"messages": [{"id": "next", "text": "next"}], "paused": False},
        }))
    queued = sorted([session["id"], second_session["id"]])
    assert sessions.queued_thread_ids(limit=1) == queued[:1]
    assert sessions.queued_thread_ids(after=queued[0]) == queued[1:]
    sessions.append_event(queued[1], relay_event("session.queue", queued[1], {
        "queue": {"messages": [{"id": "next", "text": "next"}], "paused": True},
    }))
    assert sessions.queued_thread_ids() == queued[:1]
    tasks = DatabaseTaskStore(url)
    for i in range(5):
        task = tasks.create_task({"title": str(i), "ownerUserId": owner})
        tasks.assign_task(task["id"], "codex")
    first = tasks.list_dispatchable_tasks(limit=2)
    second = tasks.list_dispatchable_tasks(limit=2, after=first[-1])
    third = tasks.list_dispatchable_tasks(limit=2, after=second[-1])
    assert len({t["id"] for t in [*first, *second, *third]}) == 5
    assert len(tasks.list_tasks(user_id=owner, limit=2)) == 2


def test_postgres_managed_nodes_lock_independently_and_enrollment_is_shared(migrated_schema):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from relay.persistence.daemon.managed_nodes import DatabaseManagedNodeStore
    url, _ = migrated_schema
    a, b = DatabaseManagedNodeStore(url), DatabaseManagedNodeStore(url)
    one = a.create_node({'userId': 'one'})
    two = a.create_node({'userId': 'two'})
    with ThreadPoolExecutor(2) as pool:
        with a._mutation_scope(one['id']):
            assert pool.submit(b.create_attempt, two['id']).result(timeout=3)[0]['managedNodeId'] == two['id']
        barrier = Barrier(2)
        def attempt(store):
            barrier.wait()
            try:
                return store.create_attempt(one['id'])
            except ValueError:
                return None
        results = list(pool.map(attempt, [a, b]))
    winners = [result for result in results if result]
    assert len(winners) == 1
    record, credential = winners[0]
    assert b.consume_enrollment_grant(credential)[1] == record
    b.complete_enrollment_grant(credential, 'runtime-one')
    with pytest.raises(PermissionError):
        a.complete_enrollment_grant(credential, 'runtime-two')


def test_postgres_recovery_claims_disjoint_pages_and_expired_claims_recover(migrated_schema):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import datetime, timedelta
    from sqlalchemy import insert, update
    from relay.persistence.daemon.store import DatabaseDaemonStore
    from relay.persistence.daemon.rows import node_to_row, run_request_to_row
    url, _ = migrated_schema
    a, b = DatabaseDaemonStore(url), DatabaseDaemonStore(url)
    node_id = str(uuid.uuid4())
    now = datetime.now(UTC).isoformat()
    node = {'id': node_id, 'status': 'ready', 'workspacePath': '/work', 'sandboxMode': 'none', 'createdAt': now, 'updatedAt': now}
    with a.engine.begin() as conn:
        conn.execute(insert(a.nodes).values(**node_to_row(node)))
        for index in range(4):
            request = {'id': str(uuid.uuid4()), 'sessionId': str(uuid.uuid4()), 'taskGoal': 'test', 'assignments': [], 'status': 'running', 'createdAt': now, 'updatedAt': now}
            if index % 2:
                request['currentCommandId'] = str(uuid.uuid4())
            conn.execute(insert(a.run_requests).values(**run_request_to_row(request, node_pk=node_id)))
    with ThreadPoolExecutor(2) as pool:
        pages = list(pool.map(lambda store: store.claim_recovery_requests(limit=2), [a, b]))
    assert [len(page) for page in pages] == [2, 2]
    assert len({r['id'] for page in pages for r in page}) == 4
    assert a.claim_recovery_requests(limit=2) == []
    with a.engine.begin() as conn:
        conn.execute(update(a.run_requests).values(recovery_after=datetime.now(UTC) - timedelta(seconds=1)))
    assert len(b.claim_recovery_requests(limit=2)) == 2


def test_postgres_stream_cursor_and_scalability_migration_roundtrip(migrated_schema):
    from sqlalchemy import inspect
    url, _ = migrated_schema
    store = DatabaseSessionStore(url)
    session = store.create_session({'taskGoal': 'cursor', 'workspacePath': '/work'})
    cursor = session['events'][0]['id']
    assert store.read_event_page(session['id'], after_event_id=cursor)['events'] == []
    config = Config(str(REPO_ROOT / 'backend' / 'alembic.ini'))
    config.set_main_option('script_location', str(BACKEND_ROOT / 'migrations'))
    command.downgrade(config, '20260917_0075')
    assert 'managed_node_records' not in inspect(store.engine).get_table_names()
    assert 'profile_images' not in inspect(store.engine).get_table_names()
    assert store.get_session(session['id'])['events'][0]['id'] == cursor
    command.upgrade(config, 'head')
    assert store.read_event_page(session['id'], after_event_id=cursor)['events'] == []


@pytest.mark.parametrize("kind", ["webhook", "manual", "schedule"])
def test_automation_matchers_do_not_double_fire_shared_pending_state(migrated_schema, kind):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import datetime
    from threading import Event
    from relay.automations.service import AutomationService
    from relay.persistence.automation.store import DatabaseAutomationStore
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    tasks = DatabaseTaskStore(url)
    sessions = DatabaseSessionStore(url)
    automations = DatabaseAutomationStore(url)
    routine = tasks.create_task({"title": "Hook", "isRoutine": True, "routineEnabled": True,
                                 "assignedAgent": "codex", "routineTrigger": {"kind": kind}})
    automations.save_state(routine["id"], {**automations.get_state(routine["id"]), "pending": True,
                                           "pending_events": [{"eventType": "webhook" if kind == "webhook" else "manual", "depth": 0, "payload": {}}],
                                           "pending_since": datetime.now(UTC)})
    entered, release = Event(), Event()
    original = tasks.create_triggered_occurrence
    def delayed(*args, **kwargs):
        entered.set()
        assert release.wait(10)
        return original(*args, **kwargs)
    tasks.create_triggered_occurrence = delayed
    first = AutomationService(task_store=tasks, session_store=sessions, automation_store=automations,
                              project_store=None)
    second = AutomationService(task_store=DatabaseTaskStore(url), session_store=sessions,
                               automation_store=automations, project_store=None)
    now = datetime.now(UTC)
    with ThreadPoolExecutor(max_workers=2) as executor:
        running = executor.submit(first.tick, now)
        assert entered.wait(10)
        try:
            second_result = second.tick(now)
        finally:
            release.set()
        first_result = running.result(timeout=10)
    assert first_result + second_result == 1
    assert len(tasks.get_task(routine["id"])["occurrenceIds"]) == 1
    assert automations.get_state(routine["id"])["fired_count"] == 1


def test_automation_migrations_preserve_legacy_routines(migrated_schema, monkeypatch):
    from relay.persistence.task.store import DatabaseTaskStore
    url, _ = migrated_schema
    tasks = DatabaseTaskStore(url)
    routine = tasks.create_task({"title": "Legacy routine", "isRoutine": True, "routineEnabled": True,
                                 "routineCadence": "weekly", "routineNextRunDate": "2026-10-09"})
    monkeypatch.setenv("RELAY_DATABASE_URL", url)
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20260924_0080")
    command.upgrade(config, "head")
    with tasks.engine.connect() as conn:
        kind = conn.scalar(text("SELECT routine_trigger_kind FROM tasks WHERE id = :id"), {"id": routine["id"]})
    assert kind == "schedule"
    restored = tasks.get_task(routine["id"])
    assert restored["routineNextRunDate"] == "2026-10-09"
    assert "routineTrigger" not in restored
    assert restored["events"] == routine["events"]


def test_automation_ledger_migration_restores_snapshot_and_event_links(migrated_schema):
    from relay.persistence.events import relay_event
    from relay.persistence.task.store import DatabaseTaskStore
    from relay.security.auth import DatabaseAccountAuthStore

    url, _ = migrated_schema
    store = DatabaseTaskStore(url)
    auth = DatabaseAccountAuthStore(url)
    owner = auth.create_account("owner", "fixture-pass", email="owner@relay.test")["userId"]
    outsider = auth.create_account("outsider", "fixture-pass", email="outsider@relay.test")["userId"]
    parent = store.create_task({"title": "Daily", "ownerUserId": owner, "isRoutine": True})["id"]
    older, newer, foreign = [
        store.create_task({"title": title, "ownerUserId": user})["id"]
        for title, user in (("Snapshot only", owner), ("Event only", owner), ("Foreign", outsider))
    ]
    store.append_event(parent, relay_event("task.occurrence_created", parent, {
        "occurrenceId": newer, "scheduledFor": "2026-11-23",
    }))
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261124_0132")
    with store.engine.begin() as conn:
        conn.execute(text("""
            UPDATE tasks SET snapshot = jsonb_set(snapshot, '{occurrenceIds}',
                jsonb_build_array(CAST(:older AS text), CAST(:foreign AS text), 'invalid-id'))
            WHERE id = :parent
        """), {"older": older, "foreign": foreign, "parent": parent})

    command.upgrade(config, "head")
    first = store.occurrence_positions(parent, owner, limit=1)
    rest = store.occurrence_positions(parent, owner, before=first[0], limit=5)
    assert {position[2] for position in first + rest} == {older, newer}
    assert len(first) == len(rest) == 1
    assert store.occurrence_positions(parent, outsider, limit=10) == []

    # An old worker can still write after the migration and before it restarts.
    incoming = store.create_task({"title": "Previous release writer", "ownerUserId": owner})["id"]
    with store.engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO task_events (id, task_id, sequence, type, timestamp, payload)
            SELECT :id, :parent, max(sequence) + 1, 'task.occurrence_created', now(),
                   jsonb_build_object('occurrenceId', CAST(:child AS text))
            FROM task_events WHERE task_id = :parent
        """), {"id": str(uuid.uuid4()), "parent": parent, "child": incoming})
    assert {position[2] for position in store.occurrence_positions(parent, owner, limit=10)} == {older, newer, incoming}


def test_schema_review_backfills_derived_columns_and_projections(migrated_schema):
    from relay.persistence.daemon.store import DatabaseDaemonStore
    from relay.persistence.events import relay_event
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    owner = str(uuid.uuid4())
    sessions = DatabaseSessionStore(url)
    tasks = DatabaseTaskStore(url)
    daemons = DatabaseDaemonStore(url)
    session = sessions.create_session(
        {"taskGoal": "Backfill", "workspacePath": "/work", "ownerUserId": owner}
    )
    sid = session["id"]
    for artifact_id, name, created in (
        ("a1", "a.txt", "2026-10-01T00:00:01.000Z"),
        ("b1", "b.txt", None),
        ("a2", "a.txt", "2026-10-01T00:00:09.000Z"),
        ("a3", "a.txt", "2026-10-01T00:00:02.000Z"),
    ):
        artifact = {"id": artifact_id, "kind": "workspace_file", "title": name,
                    "workspaceRelativePath": name}
        if created:
            artifact["createdAt"] = created
        sessions.append_event(sid, relay_event("artifact.created", sid, {"artifact": artifact}))
    sessions.append_event(sid, relay_event("session.deletion_requested", sid, {"requestedBy": "x"}))
    task = tasks.create_task({"title": "Gone", "ownerUserId": owner})
    tasks.link_session(task["id"], sid)
    tasks.delete_task(task["id"])
    daemons.register_node({"id": str(uuid.uuid4()), "workspacePath": "/w",
                           "workspaceId": "repo", "status": "ready", "agents": {"codex": "ready"},
                           "createdAt": "2026-10-01T00:00:00.000Z",
                           "updatedAt": "2026-10-01T00:00:00.000Z"})
    node_id = daemons.list_nodes()[0]["id"]
    request_id = str(uuid.uuid4())
    daemons.stage_command(node_id, {"id": str(uuid.uuid4()), "type": "run.start", "sessionId": sid,
                                    "runId": str(uuid.uuid4()), "agent": "codex", "taskGoal": "g",
                                    "_runRequestId": request_id})
    before = sessions.list_artifact_summaries(owner_user_id=owner, limit=10)

    config = Config(str(REPO_ROOT / "backend" / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261010_0084")
    command.upgrade(config, "head")

    after = sessions.list_artifact_summaries(owner_user_id=owner, limit=10)
    assert [a["id"] for a in after] == [a["id"] for a in before] == ["a2", "b1"]
    assert [session_id for _, session_id in sessions.list_pending_deletion_ids()] == [sid]
    assert tasks.list_task_summaries(user_id=owner) == []
    assert daemons.pending_command_for_run_request(request_id)["command"]["_runRequestId"] == request_id
    with sessions.engine.connect() as conn:
        links = conn.execute(text("SELECT count(*) FROM task_sessions")).scalar_one()
        valid = conn.execute(text(
            "SELECT convalidated FROM pg_constraint WHERE conname = 'task_sessions_session_id_fkey'"
            # Every test schema has this constraint; pin it to this schema's table.
            " AND conrelid = 'task_sessions'::regclass"
        )).scalar_one()
    assert links == 1 and valid is True
    sessions.delete_session(sid)
    with sessions.engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM task_sessions")).scalar_one() == 0


def test_postgres_output_compaction_redacts_in_place(migrated_schema):
    from datetime import datetime, timedelta

    from relay.persistence.events import relay_event
    from relay.persistence.org.settings import DatabaseOrgSettingsStore

    url, _ = migrated_schema
    settings = DatabaseOrgSettingsStore(url)
    settings.update_settings(max_task_rounds=9, output_retention_days=0)
    config = Config(str(REPO_ROOT / "backend" / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261226_0152")
    sessions = DatabaseSessionStore(url)
    sid = sessions.create_session({"taskGoal": "Old", "workspacePath": "/work"})["id"]
    run = {"runId": str(uuid.uuid4()), "agent": "codex"}
    sessions.append_event(sid, relay_event("agent.started", sid, run))
    sessions.append_event(
        sid, relay_event("agent.output", sid, {**run, "stream": "stdout", "text": "x" * 500}),
        hydrate_events=False,
    )
    sessions.append_event(
        sid,
        relay_event("agent.output.batch", sid, {**run, "entries": [
            {"stream": "stderr", "text": "y" * 500, "sequence": 4}]}),
        hydrate_events=False,
    )
    sessions.append_event(sid, relay_event("agent.completed", sid, {
        **run, "status": "completed", "exitCode": 0,
        "agentLog": '{"type":"thinking","text":"private"}\n{"type":"agent_message","text":"final"}'}))
    later = datetime.now(UTC) + timedelta(seconds=1)

    command.upgrade(config, "head")
    assert settings.get_settings()["maxTaskRounds"] == 9
    assert sessions.output_retention_days() is None
    settings.update_settings(output_retention_days=7)
    assert sessions.output_retention_days() == 7
    assert sessions.compact_completed_run_output(older_than=later) == 3
    assert sessions.compact_completed_run_output(older_than=later) == 0

    events = sessions.get_session(sid)["events"]
    assert "private" not in str(events) and "final" in events[-1]["agentLog"]
    output, batch = [e for e in events if e["type"].startswith("agent.output")]
    assert output["text"] == "" and output["compacted"] is True and output["stream"] == "stdout"
    assert batch["entries"] == [{"stream": "stderr", "text": "", "sequence": 4}]
    with sessions.engine.connect() as conn:
        position = conn.execute(text(
            "SELECT position FROM maintenance_cursors WHERE name = 'session_output_compaction'"
        )).scalar_one()
    assert position["id"] == sid


def test_password_reset_redemption_waits_for_account_before_claiming_link(migrated_schema):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import datetime
    from threading import Event

    from relay.notifications.mailer import NullMailer
    from relay.security.auth import DatabaseAccountAuthStore
    from relay.security.password_resets import ResetNotLiveError, password_reset_store_for
    from relay.accounts.password_reset import PasswordResetService
    from sqlalchemy import event, select, update
    from sqlalchemy.sql.dml import Update

    url, _ = migrated_schema
    auth = DatabaseAccountAuthStore(url)
    account = auth.create_account("ada", "kestrel-vault-7719", user_id="ada", email="ada@example.com")
    service = PasswordResetService(password_reset_store_for(auth), NullMailer())
    token = service.admin_issue("ada", web_origin="https://relay.test").url.split("#token=", 1)[1]
    waiting_for_account = Event()

    def observe_lock(conn, clause, multiparams, params, options):
        if getattr(clause, "_for_update_arg", None) is not None or (
            isinstance(clause, Update) and clause.table.name == "auth_accounts"
        ):
            waiting_for_account.set()

    with ThreadPoolExecutor() as workers:
        try:
            with auth.engine.begin() as issuer:
                issuer.execute(select(auth.accounts.c.id).where(
                    auth.accounts.c.id == account["id"]
                ).with_for_update())
                event.listen(auth.engine, "before_execute", observe_lock)
                completion = workers.submit(service.complete, token, "harbor-lantern-5521")
                assert waiting_for_account.wait(5)
                # A competing issuer holds the Account. Redemption must not
                # hold the reset row while waiting, or this NOWAIT lock fails.
                issuer.execute(select(auth.password_resets.c.id).where(
                    auth.password_resets.c.account_id == account["id"]
                ).with_for_update(nowait=True))
                issuer.execute(update(auth.password_resets).where(
                    auth.password_resets.c.account_id == account["id"]
                ).values(used_at=datetime.now(UTC)))
            # After the issuer retires the token and releases its lock,
            # redemption must recheck it rather than changing the password.
            with pytest.raises(ResetNotLiveError):
                completion.result(timeout=5)
        finally:
            event.remove(auth.engine, "before_execute", observe_lock)
    assert auth.authenticate("ada", "kestrel-vault-7719") is not None


def test_account_email_index_is_case_insensitive_and_reversible(
    migrated_schema: tuple[str, str],
) -> None:
    """Alembic's comparison skips expression indexes, so check 0126 directly."""
    url, schema = migrated_schema
    config = Config(str(REPO_ROOT / "backend" / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    engine = create_engine(url)
    index_sql = text(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = :schema "
        "AND indexname = 'uq_auth_accounts_email_lower'"
    )
    insert_account = text(
        "INSERT INTO auth_accounts (id, username, email, role, password_hash, created_at, updated_at) "
        "VALUES (gen_random_uuid(), :username, :email, 'user', 'x', now(), now())"
    )
    try:
        with engine.connect() as connection:
            definition = connection.execute(index_sql, {"schema": schema}).scalar_one()
        assert "UNIQUE" in definition and "lower(email)" in definition
        with engine.begin() as connection:
            connection.execute(insert_account, {"username": "one", "email": "dup@example.com"})
            connection.execute(insert_account, {"username": "legacy-a", "email": None})
            connection.execute(insert_account, {"username": "legacy-b", "email": None})
        with pytest.raises(SQLAlchemyError), engine.begin() as connection:
            connection.execute(insert_account, {"username": "two", "email": "DUP@example.com"})

        command.downgrade(config, "20261112_0125")
        with engine.begin() as connection:
            assert connection.execute(index_sql, {"schema": schema}).first() is None
            connection.execute(insert_account, {"username": "two", "email": "DUP@example.com"})
        with pytest.raises(RuntimeError, match="audit-account-emails"):
            command.upgrade(config, "head")
        with engine.connect() as connection:
            assert connection.execute(index_sql, {"schema": schema}).first() is None
            assert connection.execute(text("SELECT count(*) FROM auth_accounts")).scalar() == 4
    finally:
        engine.dispose()


def test_run_output_cursor_uses_the_run_key_for_batches(migrated_schema):
    url, _ = migrated_schema
    engine = create_engine(url)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("SET LOCAL enable_seqscan = off")
            conn.exec_driver_sql("SET LOCAL plan_cache_mode = force_generic_plan")
            conn.exec_driver_sql(
                "PREPARE output_cursor(uuid, text) AS SELECT payload FROM session_events "
                "WHERE session_id = $1 AND type = 'agent.output.batch' AND payload ->> 'runId' = $2"
            )
            plan = "\n".join(conn.exec_driver_sql(
                "EXPLAIN EXECUTE output_cursor('00000000-0000-0000-0000-000000000000', 'run')"
            ).scalars())
        assert "ix_session_events_run_output" in plan
        assert "Index Cond:" in plan and "runId" in plan.split("Index Cond:", 1)[1].splitlines()[0]
    finally:
        engine.dispose()


def test_issue_search_migration_backfills_existing_rows(migrated_schema):
    from datetime import date

    from relay.core.issue_listing import IssueListRequest
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    tasks = DatabaseTaskStore(url)
    owner = str(uuid.uuid4())
    record = tasks.create_task({
        "ownerUserId": owner, "title": "Étape ΟΣ", "description": "İSTANBUL 100%_", "tags": ["Café"],
    })
    command.downgrade(config, "20261128_0136")
    with tasks.engine.connect() as conn:
        assert not inspect(conn).has_table("task_issue_search")
    command.upgrade(config, "head")

    def find(query):
        rows, _ = tasks.issue_page(IssueListRequest(owner=owner, today=date.today(), query=query.lower()))
        return [row["id"] for row in rows]

    assert find("ος İSTANBUL 100%_") == [record["id"]]
    assert find("CAFÉ") == [record["id"]]
    with tasks.engine.connect() as conn:
        freshness = conn.scalar(text("SELECT xmin::text FROM task_issue_search WHERE task_id = :id"), {"id": record["id"]})
    tasks.record_activity(record["id"], "Keep search text unchanged.")
    with tasks.engine.connect() as conn:
        assert conn.scalar(text("SELECT xmin::text FROM task_issue_search WHERE task_id = :id"), {"id": record["id"]}) == freshness
    tasks.update_task(record["id"], {"description": "touched", "tags": ["Plan"]})
    assert find("İSTANBUL") == []
    assert find("Plan") == [record["id"]]
    tasks.delete_task(record["id"])
    with tasks.engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM task_issue_search")) == 0


def test_skill_projection_backfill_matches_legacy_replay(migrated_schema, tmp_path, monkeypatch):
    from relay.persistence.db_time import parse_db_time
    from relay.persistence.skill.objects import LocalSkillObjectStore
    from relay.persistence.skill.store import DatabaseSkillStore
    from relay.security.auth import DatabaseAccountAuthStore
    from sqlalchemy import update

    url, _ = migrated_schema
    config = Config(str(REPO_ROOT / "backend" / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    owner = DatabaseAccountAuthStore(url).ensure_user("alice")["id"]
    command.downgrade(config, "20261124_0131")
    store = DatabaseSkillStore(url, object_store=LocalSkillObjectStore(tmp_path / "objects"))
    original = "2026-11-24T00:00:00.000Z"
    revised = "2026-11-24T00:00:00.005Z"
    times = iter((original, revised, original, revised))
    with monkeypatch.context() as scoped:
        scoped.setattr("relay.persistence.skill.writes.now_iso", lambda: next(times))
        skills = [store.create_skill(owner, {
            "name": name,
            "files": [{"path": "SKILL.md", "content": f"---\nname: {name}\ndescription: Test\n---\nBody".encode()}],
        }) for name in ("legacy", "edited")]
    legacy, edited = skills
    edited = store.update_skill(edited["id"], {"displayName": "Edited after publication"})
    store.upsert_assignment(legacy["id"], target_type="user", target_id=owner,
                            mode="optional", pin="stable", invocation="implicit", created_by_user_id=owner)
    with store.engine.begin() as conn:
        conn.execute(update(store.skills).where(store.skills.c.id == legacy["id"]).values(
            updated_at=parse_db_time(original), snapshot={**legacy, "updatedAt": original},
        ))
    events_before = store.events(legacy["id"])

    command.upgrade(config, "head")

    assert store.get_skill(legacy["id"]) == legacy
    assert store.get_skill(edited["id"]) == edited
    assert store.events(legacy["id"]) == events_before


def test_compact_automation_snapshot_downgrade_restores_ordered_occurrence_history(migrated_schema):
    from relay.persistence.events import relay_task_event
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    store = DatabaseTaskStore(url)
    automation = store.create_task({"title": "Nightly", "isRoutine": True, "routineState": "active",
                                    "assignedAgent": "codex"})
    automation_id = automation["id"]
    missing = "11111111-1111-4111-8111-111111111111"
    store.append_event(automation_id, relay_task_event(
        "task.occurrence_created", automation_id, {"occurrenceId": missing},
    ))
    ids = [store.create_triggered_occurrence(automation_id, run_date="2026-12-06",
            trigger_kind="task_event", depth=0, context="")["id"] for _ in range(3)]
    store.append_event(automation_id, relay_task_event(
        "task.occurrence_created", automation_id, {"occurrenceId": ids[0]},
    ))
    assert [store.automation_occurrence_number(automation_id, item) for item in ids] == [2, 3, 4]
    with store.engine.connect() as conn:
        assert conn.scalar(text("SELECT NOT (snapshot ? 'occurrenceIds') FROM tasks WHERE id = :id"),
                           {"id": automation["id"]})
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261204_0139")
    with store.engine.connect() as conn:
        assert conn.scalar(text("SELECT snapshot -> 'occurrenceIds' FROM tasks WHERE id = :id"),
                           {"id": automation_id}) == [missing, *ids]
    command.upgrade(config, "head")
    assert store.active_automation_occurrence_id(automation["id"], None) in ids
    assert store.get_task(automation_id)["occurrenceIds"] == [missing, *ids]
    assert [store.automation_occurrence_number(automation_id, item) for item in ids] == [2, 3, 4]


def test_artifact_lifecycle_migration_releases_only_completed_payloads_and_recovers_old_deletions(migrated_schema):
    from sqlalchemy import select, update

    from blob_fakes import MemoryBlobStore

    url, _ = migrated_schema
    blobs = MemoryBlobStore()
    store = DatabaseSessionStore(url, blob_store=blobs)
    live = store.create_session({"taskGoal": "Keep artifacts", "workspacePath": "/ws"})
    deleted = store.create_session({"taskGoal": "Delete artifacts", "workspacePath": "/ws"})
    artifact = {
        "id": str(uuid.uuid4()), "kind": "workspace_file", "title": "deck.pdf",
        "path": "/ws/deck.pdf", "workspaceRelativePath": "deck.pdf", "createdAt": live["createdAt"],
    }
    store.index_workspace_artifact(live["id"], artifact, b"snapshot")
    old_key = f"session-artifacts/{deleted['id']}/previous-snapshot"
    blobs.put(old_key, b"orphaned snapshot", content_type=None)
    store.delete_session(deleted["id"])

    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261206_0142")
    item = {**artifact, "contentBase64": "c25hcHNob3Q="}
    for status in ("pending", "indexed", "failed"):
        assert store.enqueue_workspace_artifacts(live["id"], status, None, [item]) == 1
    batches = store.artifact_index_batches
    with store.engine.begin() as conn:
        conn.execute(update(batches).values(status=batches.c.run_id))

    command.upgrade(config, "head")
    store.verify_schema()
    with store.engine.connect() as conn:
        payloads = dict(conn.execute(select(batches.c.status, batches.c["items"])).all())
    assert payloads == {"indexed": [], "pending": [item], "failed": [item]}
    assert store.enqueue_workspace_artifacts(live["id"], "indexed", None, [item]) == 0
    assert store.read_artifact_content(live["id"], artifact["id"]) == b"snapshot"
    now = datetime.now(UTC)
    assert store.purge_due_artifact_snapshots(retention_days=366, now=now) == 0
    assert blobs.get(old_key) == b"orphaned snapshot"
    assert store.purge_due_artifact_snapshots(retention_days=366, now=now + timedelta(days=367)) == 1
    assert blobs.get(old_key) is None
    assert store.read_artifact_content(live["id"], artifact["id"]) == b"snapshot"


def test_automation_directory_migration_preserves_unicode_search_and_order(migrated_schema):
    from relay.core.automation_listing import AutomationListRequest
    from relay.persistence.task.store import DatabaseTaskStore

    url, _ = migrated_schema
    tasks = DatabaseTaskStore(url)
    owner = str(uuid.uuid4())
    apple = tasks.create_task({
        "ownerUserId": owner, "isRoutine": True, "title": "Ápple ΟΣ",
        "description": "İSTANBUL 100%_", "tags": ["Café"],
    })
    banana = tasks.create_task({"ownerUserId": owner, "isRoutine": True, "title": "banana"})
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261207_0143")
    command.upgrade(config, "head")
    rows, meta = tasks.automation_page(AutomationListRequest(owner, datetime.now(UTC), sort="title"))
    assert [row["id"] for row in rows] == [apple["id"], banana["id"]]
    assert meta["tags"] == ["Café"]
    assert meta["counts"]["paused"] == 2
    rows, _ = tasks.automation_page(AutomationListRequest(
        owner, datetime.now(UTC), search="ΟΣ İSTANBUL 100%_".lower(), tag="CAFÉ".lower(),
    ))
    assert [row["id"] for row in rows] == [apple["id"]]
    tasks.update_task(apple["id"], {"description": "Next instructions"})
    rows, _ = tasks.automation_page(AutomationListRequest(owner, datetime.now(UTC), search="next instructions"))
    assert [row["id"] for row in rows] == [apple["id"]]


def test_channel_index_upgrade_preserves_legacy_bindings_until_resolved(migrated_schema):
    from relay.persistence.project.store import ChannelBindingConflict, DatabaseProjectStore
    from relay.security.auth import DatabaseAccountAuthStore

    url, _ = migrated_schema
    config = Config(str(BACKEND_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    command.downgrade(config, "20261226_0153")
    owner = DatabaseAccountAuthStore(url).create_account(
        "channel-owner", "kestrel-vault-7719", user_id="channel-owner", email="channel-owner@example.com"
    )["userId"]
    store = DatabaseProjectStore(url)
    first, second = [
        store.create_project(owner, {"name": name, "computerId": "device:review", "members": []})
        for name in ("Marketing", "Sales")
    ]
    patch = {"telegramIntegrationId": "shared"}
    for project in (first, second):
        store.update_project(project["id"], patch, expected_version=project["version"])
    with pytest.raises(RuntimeError, match="Multiple live Projects"):
        command.upgrade(config, "head")
    assert all(p["telegramIntegrationId"] == "shared" for p in store.list_projects(owner))
    saved = store.update_project(second["id"], {"telegramIntegrationId": None}, expected_version=2)
    command.upgrade(config, "head")
    with pytest.raises(ChannelBindingConflict):
        store.update_project(second["id"], patch, expected_version=saved["version"])
    assert store.get_project(second["id"]) == saved
