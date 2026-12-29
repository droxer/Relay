"""Run synchronous control-plane checks without blocking the event loop."""

from __future__ import annotations

import asyncio
from abc import ABC, abstractmethod
from collections.abc import Callable

from loguru import logger


async def finish_in_thread[T](callback: Callable[[], T]) -> T:
    """Keep the caller's lock until the thread finishes its store writes."""
    work = asyncio.create_task(asyncio.to_thread(callback))
    cancelled = None
    while not work.done():
        try:
            # Cancelling wait() leaves the thread's task alive, even if
            # shutdown is requested more than once.
            await asyncio.wait((work,))
        except asyncio.CancelledError as exc:
            cancelled = exc
    if cancelled is not None:
        # A failing write must not turn shutdown into a retryable tick.
        raise cancelled from work.exception()
    return work.result()


class ThreadedWorker(ABC):
    """One immediate check, then a delay after each completed check.

    Embedded workers own a loop. The external worker runs individual ticks
    under the queue's execution lock and handles failures itself.
    """

    interval_seconds: float

    def __init__(self, name: str) -> None:
        self._name = name
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    @abstractmethod
    def tick(self) -> object:
        """Process a bounded batch, checking _stop before taking more leases."""

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop = asyncio.Event()
        self._task = asyncio.create_task(self._run(), name=self._name)

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await finish_in_thread(self.tick)
            except Exception:  # noqa: BLE001 - isolate failed checks and retry on the next tick
                logger.exception("{} tick failed", self._name)
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            await self._task
            self._task = None
