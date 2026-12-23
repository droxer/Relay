"""Drain durable artifact snapshot deletions in either background mode."""

from __future__ import annotations

import asyncio

from loguru import logger

from ..persistence.session.protocol import SessionStore


class ArtifactDeletionWorker:
    interval_seconds = 60

    def __init__(self, store: SessionStore, *, retention_days: int) -> None:
        self.store = store
        self.retention_days = retention_days
        self._task: asyncio.Task[None] | None = None
        self._stop = asyncio.Event()

    def tick(self) -> int:
        return self.store.purge_due_artifact_snapshots(retention_days=self.retention_days)

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="relay-artifact-deletion")

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(self.tick)
            except Exception:  # noqa: BLE001 - the next tick recovers durable work
                logger.exception("Artifact deletion tick failed")
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        if self._task:
            self._stop.set()
            await self._task
            self._task = None
