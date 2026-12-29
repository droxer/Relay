"""Lifecycle guarantees shared by synchronous control-plane checks."""

import asyncio
import threading
from unittest.mock import Mock

from relay.execution.artifact_deletion import ArtifactDeletionWorker
from relay.notifications.watcher import ComputerNotificationWatcher


def test_failed_tick_retries_off_loop_then_shutdown_waits_for_the_write():
    async def run():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        release = threading.Event()
        threads = []

        def purge(**kwargs):
            threads.append(threading.get_ident())
            if len(threads) == 1:
                raise RuntimeError("transient storage error")
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(timeout=5)
            return 1

        worker = ArtifactDeletionWorker(Mock(purge_due_artifact_snapshots=purge), retention_days=7)
        worker.interval_seconds = 0.01
        worker.start()
        try:
            await asyncio.wait_for(entered.wait(), 5)
            stopping = asyncio.create_task(worker.stop())
            await asyncio.sleep(0)
            assert not stopping.done()
        finally:
            release.set()
        await asyncio.wait_for(stopping, 5)
        assert len(threads) == 2
        assert threading.get_ident() not in threads

    asyncio.run(run())


def test_watcher_restart_after_timeout_resumes_only_after_the_last_write(monkeypatch):
    monkeypatch.setattr("relay.notifications.watcher.STOP_TIMEOUT_SECONDS", 0.01)

    async def run():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        resumed = asyncio.Event()
        release = threading.Event()
        writes = []

        def tick():
            if not writes:
                writes.append("started")
                loop.call_soon_threadsafe(entered.set)
                assert release.wait(timeout=5)
                writes.append("finished")
            else:
                writes.append("resumed")
                loop.call_soon_threadsafe(resumed.set)

        watcher = ComputerNotificationWatcher(Mock(), Mock(), Mock(), interval_seconds=0.01)
        monkeypatch.setattr(watcher, "tick", tick)
        watcher.start()
        try:
            await asyncio.wait_for(entered.wait(), 5)
            await asyncio.wait_for(watcher.stop(), 1)
            watcher.start()
            release.set()
            await asyncio.wait_for(resumed.wait(), 2)
            assert writes[:3] == ["started", "finished", "resumed"]
        finally:
            release.set()
            monkeypatch.setattr("relay.notifications.watcher.STOP_TIMEOUT_SECONDS", 5)
            await watcher.stop()

    asyncio.run(run())


def test_scheduler_shutdown_does_not_retry_a_failed_inflight_write(monkeypatch):
    from relay.tasks.scheduler import TaskScheduler

    async def run():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        release = threading.Event()

        def write(_loop):
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(timeout=5)
            raise RuntimeError("write failed during shutdown")

        scheduler = TaskScheduler(task_store=Mock(), registry=Mock(), backend=Mock(), interval_seconds=60)
        write_check = Mock(side_effect=write)
        monkeypatch.setattr(scheduler, "_tick_sync", write_check)
        scheduler.start()
        try:
            await asyncio.wait_for(entered.wait(), 5)
            stopping = asyncio.create_task(scheduler.stop())
            await asyncio.sleep(0)
            assert not stopping.done()
            release.set()
            await asyncio.wait_for(asyncio.shield(stopping), 1)
            write_check.assert_called_once()
        finally:
            release.set()
            await scheduler.stop()

    asyncio.run(run())
