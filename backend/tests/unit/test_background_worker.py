from __future__ import annotations

import asyncio
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call

import pytest

from relay.background import (
    create_worker_app,
    interval_cron,
    apply_worker_schema,
    run_worker,
    worker_conninfo,
)
from relay.bootstrap.control_plane import build_control_plane
from relay.bootstrap.runtime import BackgroundServices
from relay.core.settings import AppSettings
from relay.workers.periodic import ThreadedWorker


def services(*, all_checks=False):
    return BackgroundServices(
        issue_sync=Mock(spec=ThreadedWorker, interval_seconds=15),
        scheduler=SimpleNamespace(tick=AsyncMock(), interval_seconds=10),
        computer_notifications=Mock(spec=ThreadedWorker, interval_seconds=15),
        execution_lifecycle=Mock(spec=ThreadedWorker, interval_seconds=5),
        artifact_indexer=Mock(spec=ThreadedWorker, interval_seconds=5) if all_checks else None,
        artifact_deletion=Mock(spec=ThreadedWorker, interval_seconds=60) if all_checks else None,
        connection_poller=Mock(spec=ThreadedWorker, interval_seconds=15) if all_checks else None,
        decision_email=Mock(spec=ThreadedWorker, interval_seconds=15) if all_checks else None,
        report_worker=SimpleNamespace(tick=AsyncMock(), interval_seconds=5) if all_checks else None,
    )


def test_background_mode_defaults_to_embedded(monkeypatch):
    monkeypatch.delenv("RELAY_BACKGROUND_MODE", raising=False)
    assert AppSettings.from_env().background_mode == "embedded"
    monkeypatch.setenv("RELAY_BACKGROUND_MODE", "external")
    assert AppSettings.from_env().background_mode == "external"
    monkeypatch.setenv("RELAY_BACKGROUND_MODE", "typo")
    with pytest.raises(ValueError, match="RELAY_BACKGROUND_MODE"):
        AppSettings.from_env()


def test_alembic_does_not_propose_dropping_vendor_queue_tables():
    from relay.persistence import schema
    include = schema.include_alembic_object
    assert not include(None, "procrastinate_jobs", "table", True, None)
    assert include(None, "sessions", "table", True, None)
    assert include(None, "unexpected_table", "table", True, None)
    assert include(None, "procrastinate_jobs", "table", False, object())


@pytest.mark.parametrize("seconds", [1, 5, 10, 15, 30, 60, 120, 3600])
def test_interval_cron_has_the_requested_cadence(seconds):
    from croniter import croniter
    cron = croniter(interval_cron(seconds), start_time=0)
    assert cron.get_next(float) == seconds
    assert cron.get_next(float) == seconds * 2


@pytest.mark.parametrize("seconds", [0, -1, 1.5, 7, 90, float("inf")])
def test_unsupported_intervals_fail_at_startup(seconds):
    with pytest.raises(ValueError, match="interval"):
        interval_cron(seconds)


def test_worker_conninfo_preserves_credentials_and_connection_options(monkeypatch):
    from psycopg.conninfo import conninfo_to_dict
    monkeypatch.setenv("RELAY_DATABASE_URL", "postgresql+psycopg://user:p%40ss@localhost:5439/relay?sslmode=require&options=-csearch_path%3Dtest_jobs")
    assert conninfo_to_dict(worker_conninfo()) == {
        "user": "user", "password": "p@ss", "host": "localhost", "port": "5439",
        "dbname": "relay", "sslmode": "require", "options": "-csearch_path=test_jobs",
    }


def test_worker_requires_a_postgres_database(monkeypatch):
    # conftest points RELAY_DATABASE_URL at SQLite.
    with pytest.raises(ValueError, match="PostgreSQL"):
        worker_conninfo()
    monkeypatch.delenv("RELAY_DATABASE_URL")
    with pytest.raises(RuntimeError, match="RELAY_DATABASE_URL"):
        worker_conninfo()


def test_jobs_invoke_existing_services_through_a_real_procrastinate_worker():
    from procrastinate.testing import InMemoryConnector

    async def run():
        calls = services(all_checks=True)
        connector = InMemoryConnector()
        app = create_worker_app(calls, connector=connector)
        async with app.open_async():
            for name in (
                "relay.scheduler", "relay.computer_notifications", "relay.execution_recovery",
                "relay.github_issue_sync", "relay.decision_email", "relay.automation_reports",
                "relay.artifact_index", "relay.artifact_deletion", "relay.connection_polls",
            ):
                await app.tasks[name].defer_async(timestamp=0)
            await app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
        calls.scheduler.tick.assert_awaited_once()
        calls.report_worker.tick.assert_awaited_once()
        for check in (
            calls.computer_notifications, calls.execution_lifecycle, calls.issue_sync, calls.decision_email,
            calls.artifact_indexer, calls.artifact_deletion, calls.connection_poller,
        ):
            check.tick.assert_called_once_with()

    asyncio.run(run())


def test_cancelled_job_waits_for_database_work_to_finish():
    from procrastinate.testing import InMemoryConnector

    async def run():
        entered = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()
        calls = services()

        def tick():
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(timeout=5)

        calls.computer_notifications.tick = tick
        app = create_worker_app(calls, connector=InMemoryConnector())
        job = asyncio.create_task(app.tasks["relay.computer_notifications"](timestamp=0))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            job.cancel()
            await asyncio.sleep(0)
            assert not job.done()
            # A second shutdown request must not cancel the thread's waiter
            # and release the execution lock before the write has returned.
            job.cancel()
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not job.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await job

    asyncio.run(run())


@pytest.mark.parametrize("installed", [False, True])
def test_schema_install_is_explicit_and_idempotent(monkeypatch, installed):
    from relay import background
    opened = []

    @asynccontextmanager
    async def open_app():
        opened.append(True)
        yield

    app = SimpleNamespace(
        open_async=open_app, check_connection_async=AsyncMock(return_value=installed),
        schema_manager=SimpleNamespace(apply_schema_async=AsyncMock()),
    )
    monkeypatch.setattr(background, "worker_conninfo", lambda: "")
    monkeypatch.setattr(background.procrastinate, "App", lambda **kwargs: app)
    asyncio.run(apply_worker_schema())
    assert opened == [True]
    assert app.schema_manager.apply_schema_async.await_count == int(not installed)


@pytest.mark.parametrize("schema_installed", [False, True])
def test_standalone_worker_uses_external_lifespan_and_requires_schema(monkeypatch, schema_installed):
    from relay import background
    events = []

    @asynccontextmanager
    async def open_app():
        events.append("open")
        try:
            yield
        finally:
            events.append("close")

    @asynccontextmanager
    async def lifespan(mode):
        assert mode == "worker"
        events.append("lifespan")
        yield

    calls = services()
    plane = SimpleNamespace(workers=calls, lifespan=lifespan)
    worker = SimpleNamespace(open_async=open_app, check_connection_async=AsyncMock(return_value=schema_installed),
                             run_worker_async=AsyncMock())
    factory = Mock(return_value=plane)
    monkeypatch.setattr(background, "build_control_plane", factory)
    monkeypatch.setattr(background, "worker_conninfo", lambda: "")
    create_worker = Mock(return_value=worker)
    monkeypatch.setattr(background, "create_worker_app", create_worker)
    if schema_installed:
        asyncio.run(run_worker("/test/data"))
        worker.run_worker_async.assert_awaited_once()
        assert events == ["open", "lifespan", "close"]
    else:
        with pytest.raises(RuntimeError, match="worker-schema"):
            asyncio.run(run_worker("/test/data"))
        worker.run_worker_async.assert_not_awaited()
        assert events == ["open", "close"]
    assert factory.call_args.args[0] == Path("/test/data")
    create_worker.assert_called_once_with(calls)


def test_stalled_recovery_only_changes_control_checks_and_prunes_its_queue():
    from procrastinate.jobs import Status
    from procrastinate.testing import InMemoryConnector

    async def run():
        app = create_worker_app(services(), connector=InMemoryConnector())
        # A deployment can disable a check while a prior worker still holds its lock.
        assert "relay.automation_reports" not in app.tasks
        jobs = [
            SimpleNamespace(id=1, task_name="relay.scheduler"),
            SimpleNamespace(id=2, task_name="relay.automation_reports"),
            SimpleNamespace(id=3, task_name="external.non_replayable"),
        ]
        app.job_manager.get_stalled_jobs = AsyncMock(return_value=jobs)
        app.job_manager.finish_job = AsyncMock()
        app.job_manager.delete_old_jobs = AsyncMock()
        await app.tasks["relay.recover_stalled_jobs"](timestamp=60)
        assert app.job_manager.finish_job.await_args_list == [
            call(job, status=Status.FAILED, delete_job=False) for job in jobs[:2]
        ]
        await app.tasks["relay.prune_jobs"](timestamp=3600)
        app.job_manager.delete_old_jobs.assert_awaited_once_with(
            nb_hours=168, queue="relay_control", include_failed=True, include_cancelled=True, include_aborted=True,
        )

    asyncio.run(run())


@pytest.mark.parametrize("status", ["failed", "doing", "deleted"])
def test_recovery_handles_completed_job_races_but_surfaces_database_errors(status):
    from procrastinate import exceptions
    from procrastinate.jobs import Status
    from procrastinate.testing import InMemoryConnector

    async def run():
        app = create_worker_app(services(), connector=InMemoryConnector())
        app.job_manager.get_stalled_jobs = AsyncMock(return_value=[SimpleNamespace(id=1, task_name="relay.scheduler")])
        app.job_manager.finish_job = AsyncMock(side_effect=exceptions.ConnectorException())
        app.job_manager.get_job_status_async = (
            AsyncMock(side_effect=exceptions.NoResult()) if status == "deleted"
            else AsyncMock(return_value=Status(status))
        )
        if status == "doing":
            with pytest.raises(exceptions.ConnectorException):
                await app.tasks["relay.recover_stalled_jobs"](timestamp=60)
        else:
            await app.tasks["relay.recover_stalled_jobs"](timestamp=60)

    asyncio.run(run())


def test_periodic_registration_coalesces_and_serializes_each_service():
    from procrastinate.testing import InMemoryConnector
    app = create_worker_app(services(), connector=InMemoryConnector())
    for name in ("relay.scheduler", "relay.computer_notifications", "relay.execution_recovery", "relay.github_issue_sync"):
        assert app.tasks[name].lock == name
        assert app.tasks[name].queueing_lock == name
    schedules = app.periodic_registry.periodic_tasks
    assert len(schedules) >= 3


def test_disabled_scheduler_does_not_register_a_dispatch_job():
    from procrastinate.testing import InMemoryConnector
    calls = services()
    calls.scheduler = None
    app = create_worker_app(calls, connector=InMemoryConnector())
    assert "relay.scheduler" not in app.tasks
    assert "relay.computer_notifications" in app.tasks


def test_recovery_can_run_even_if_a_previous_recovery_worker_crashed():
    from procrastinate.testing import InMemoryConnector
    app = create_worker_app(services(), connector=InMemoryConnector())
    assert app.tasks["relay.recover_stalled_jobs"].lock is None
    assert app.tasks["relay.recover_stalled_jobs"].queueing_lock is not None


def test_failed_periodic_work_is_retained_for_inspection():
    from procrastinate.testing import InMemoryConnector

    async def run():
        calls = services()
        calls.scheduler.tick.side_effect = RuntimeError("temporary failure")
        connector = InMemoryConnector()
        app = create_worker_app(calls, connector=connector)
        async with app.open_async():
            job_id = await app.tasks["relay.scheduler"].defer_async(timestamp=0)
            await app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
        assert connector.jobs[job_id]["status"] == "failed"

    asyncio.run(run())


def test_external_api_keeps_automation_events_without_starting_consumers(monkeypatch, tmp_path):
    from relay.app import create_app
    monkeypatch.setenv("RELAY_BACKGROUND_MODE", "external")
    monkeypatch.setenv("RELAY_TASK_SCHEDULER_ENABLED", "1")
    api = create_app(tmp_path)
    starts = []
    for service in (api.state.task_scheduler, api.state.computer_notifications, api.state.execution_lifecycle, api.state.issue_sync):
        monkeypatch.setattr(service, "start", lambda: starts.append(True))
        monkeypatch.setattr(service, "stop", AsyncMock())

    async def run():
        async with api.router.lifespan_context(api):
            assert api.state.task_store.emit_automation_events
            assert api.state.session_store.emit_automation_events

    asyncio.run(run())
    assert starts == []


def test_embedded_api_still_starts_and_stops_services(monkeypatch, tmp_path):
    from relay.app import create_app
    monkeypatch.setenv("RELAY_BACKGROUND_MODE", "embedded")
    monkeypatch.setenv("RELAY_TASK_SCHEDULER_ENABLED", "1")
    api = create_app(tmp_path)
    starts, stops = [], []
    for service in (api.state.task_scheduler, api.state.computer_notifications, api.state.execution_lifecycle, api.state.issue_sync):
        start, stop = Mock(), AsyncMock()
        monkeypatch.setattr(service, "start", start)
        monkeypatch.setattr(service, "stop", stop)
        starts.append(start)
        stops.append(stop)

    async def run():
        async with api.router.lifespan_context(api):
            for start in starts:
                start.assert_called_once()

    asyncio.run(run())
    for stop in stops:
        stop.assert_awaited_once()


@pytest.mark.parametrize("mode", ["embedded", "external"])
def test_snapshot_cleanup_runs_with_indexing_disabled(monkeypatch, tmp_path, mode):
    from procrastinate.testing import InMemoryConnector

    from blob_fakes import MemoryBlobStore

    purged = threading.Event()

    class BlobStore(MemoryBlobStore):
        def delete_prefix(self, prefix: str) -> None:
            super().delete_prefix(prefix)
            purged.set()

    blobs = BlobStore()
    monkeypatch.setattr("relay.bootstrap.stores.blob_store_from_env", lambda: blobs)
    monkeypatch.setenv("RELAY_ARTIFACT_INDEX_ENABLED", "0")
    monkeypatch.setenv("RELAY_ARTIFACT_DELETE_RETENTION_DAYS", "0")
    plane = build_control_plane(tmp_path, AppSettings.from_env())
    store = plane.context.session_store
    session = store.create_session({"taskGoal": "Delete snapshots", "workspacePath": "/ws"})
    blobs.put(f"session-artifacts/{session['id']}/artifact", b"bytes", content_type=None)
    store.delete_session(session["id"])

    async def run():
        async with plane.lifespan("embedded" if mode == "embedded" else "worker"):
            if mode == "external":
                assert blobs.blobs
                worker = create_worker_app(plane.workers, connector=InMemoryConnector())
                async with worker.open_async():
                    await worker.tasks["relay.artifact_deletion"].defer_async(timestamp=0)
                    await worker.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
            assert await asyncio.to_thread(purged.wait, 5)

    asyncio.run(run())
    assert not blobs.blobs


@pytest.mark.parametrize("failure", ["start", "stop"])
def test_service_failure_still_unwinds_started_services(monkeypatch, tmp_path, failure):
    from relay.app import create_app

    app = create_app(tmp_path, background_mode="embedded")
    first = app.state.execution_lifecycle
    second = app.state.computer_notifications
    closed = Mock()
    monkeypatch.setattr(app.state.control_plane_notifier, "close", closed)
    monkeypatch.setattr(first, "start", Mock())
    monkeypatch.setattr(first, "stop", AsyncMock())
    monkeypatch.setattr(second, "start", Mock(side_effect=RuntimeError("start") if failure == "start" else None))
    monkeypatch.setattr(second, "stop", AsyncMock(side_effect=RuntimeError("stop")))

    async def run():
        async with app.router.lifespan_context(app):
            assert failure == "stop"

    with pytest.raises(RuntimeError, match=failure):
        asyncio.run(run())
    first.stop.assert_awaited_once()
    assert second.stop.await_count == (failure == "stop")
    closed.assert_called_once()


def test_connection_poller_stops_before_claiming_another_five_minute_lease(monkeypatch):
    from relay.automations.connection_events import ConnectionPoller

    poller = ConnectionPoller(SimpleNamespace(task_store=SimpleNamespace(engine=object())))
    claim = Mock(return_value={"target_id": "first"})
    monkeypatch.setattr("relay.automations.connection_events.claim_poll", claim)
    monkeypatch.setattr(poller, "_poll", lambda *_: poller._stop.set())
    poller.tick()
    assert claim.call_count == 1


@pytest.mark.parametrize("kind", ["connection", "email", "report"])
def test_repeated_start_preserves_one_worker_and_stop_releases_it(kind):
    from relay.api.chat.report_worker import ReportWorker
    from relay.automations.connection_events import ConnectionPoller
    from relay.notifications.decision_email import DecisionEmailWorker

    ctx = SimpleNamespace(task_store=SimpleNamespace(engine=Mock()))
    if kind == "connection":
        worker = ConnectionPoller(ctx)
    elif kind == "email":
        worker = DecisionEmailWorker(Mock(), Mock(), Mock(), Mock(), Mock(), "")
    else:
        worker = ReportWorker(ctx)
    attr = "loop" if kind == "report" else "_task"

    async def run():
        worker.start()
        first = getattr(worker, attr)
        worker.start()
        assert getattr(worker, attr) is first
        await worker.stop()
        assert first.done()
        assert getattr(worker, attr) is None

    asyncio.run(run())


@pytest.mark.parametrize(
    ("mode", "http_role", "expect_bridge", "expect_loops", "expect_queue"),
    [
        ("embedded", "api", True, True, True),
        ("external", "api", True, False, False),
        ("worker", "api", True, False, True),
        ("embedded", "daemon-ingest", False, False, False),
    ],
)
def test_process_ownership_and_reverse_shutdown(
    monkeypatch, tmp_path, mode, http_role, expect_bridge, expect_loops, expect_queue,
):
    from relay.bootstrap import control_plane

    monkeypatch.setenv("RELAY_HTTP_ROLE", http_role)
    monkeypatch.setenv("RELAY_EDGE_SECRET", "a" * 64)
    monkeypatch.setenv("RELAY_TASK_SCHEDULER_ENABLED", "1")
    events = []

    def observe(service, name):
        monkeypatch.setattr(service, "start", lambda: events.append(("start", name)))
        monkeypatch.setattr(service, "stop", AsyncMock(side_effect=lambda: events.append(("stop", name))))

    @asynccontextmanager
    async def wakeups():
        events.append(("start", "queue"))
        try:
            yield
        finally:
            events.append(("stop", "queue"))

    bridge = Mock()
    observe(bridge, "bridge")
    monkeypatch.setattr(control_plane, "database_notification_bridge", lambda *args, **kwargs: bridge)
    plane = build_control_plane(tmp_path, AppSettings.from_env())
    checks = [name for name, service in plane.workers.jobs().items() if service is not None]
    assert "relay.automation_reports" in checks
    for name, service in plane.workers.jobs().items():
        if service is not None:
            observe(service, name)
    monkeypatch.setattr(plane.workers.scheduler.thread_queue, "wakeups", wakeups)
    expected = ["bridge"] if expect_bridge else []
    if expect_loops:
        expected.extend(checks)
    if expect_queue:
        expected.append("queue")

    async def run():
        async with plane.lifespan(mode):
            assert events == [("start", name) for name in expected]

    asyncio.run(run())
    assert events == [("start", name) for name in expected] + [("stop", name) for name in reversed(expected)]
