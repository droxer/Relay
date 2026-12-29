"""Procrastinate adapters for Relay's existing control-plane services.

The queue owns delivery and worker coordination. Task admission, automation
occurrences, execution evidence, and notifications remain owned by their domain
services. No agent process is executed here.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any, cast

import procrastinate
from loguru import logger
from procrastinate.app import WorkerOptions
from procrastinate.jobs import Status

from .bootstrap.control_plane import build_control_plane
from .bootstrap.runtime import BackgroundServices, PeriodicCheck
from .core.environment import DEFAULT_RELAY_DATA_DIR
from .core.settings import AppSettings
from .core.storage_config import database_url_from_env
from .persistence.engine import postgres_conninfo
from .workers.periodic import ThreadedWorker, finish_in_thread

CONTROL_QUEUE = "relay_control"
RECOVER = "relay.recover_stalled_jobs"
PRUNE = "relay.prune_jobs"


def worker_conninfo() -> str:
    """Translate SQLAlchemy's URL without losing escaped secrets or options."""
    return postgres_conninfo(database_url_from_env(setting="relay worker"), purpose="The background worker")


def interval_cron(seconds: float) -> str:
    """Croniter's optional sixth field is seconds, after day-of-week.

    Control-plane intervals must divide a minute, hour, or day so cron has a
    uniform cadence. Embedded mode continues to support arbitrary intervals.
    """
    if math.isfinite(seconds) and seconds > 0 and seconds == int(seconds):
        interval = int(seconds)
        if interval < 60 and 60 % interval == 0:
            return f"* * * * * */{interval}"
        if interval < 3600 and interval % 60 == 0 and 3600 % interval == 0:
            return f"*/{interval // 60} * * * * 0"
        if interval <= 86400 and interval % 3600 == 0 and 86400 % interval == 0:
            return f"0 */{interval // 3600} * * * 0"
    raise ValueError(
        "Worker interval must be a positive whole number of seconds dividing "
        "a minute, hour, or day (for example 5, 10, 15, 60, 120, or 3600)."
    )


def create_worker_app(
    services: BackgroundServices,
    *,
    connector: Any | None = None,
) -> procrastinate.App:
    app = procrastinate.App(
        connector=connector if connector is not None else procrastinate.PsycopgConnector(conninfo=worker_conninfo()),
        # procrastinate reads a None graceful timeout as "wait indefinitely",
        # though its WorkerOptions type declares a float.
        worker_defaults=cast(WorkerOptions, {
            "queues": [CONTROL_QUEUE],
            "concurrency": 3,
            # Wait for store work to finish on graceful termination.
            "shutdown_graceful_timeout": None,
            # Retain failures; successful high-frequency checks need no history.
            "delete_jobs": "successful",
        }),
    )

    def periodic(name: str, seconds: float):
        def register(callback):
            task = app.task(
                name=name, queue=CONTROL_QUEUE, lock=name, queueing_lock=name,
                # The next scheduled tick rechecks durable domain state. A
                # failed tick must not introduce agent-dispatch retries.
                retry=False,
            )(callback)
            return app.periodic(cron=interval_cron(seconds))(task)
        return register

    def register_check(name: str, service: PeriodicCheck) -> None:
        @periodic(name, service.interval_seconds)
        async def check(timestamp: int) -> None:
            if isinstance(service, ThreadedWorker):
                await finish_in_thread(service.tick)
            else:
                await service.tick()

    jobs = services.jobs()
    for name, service in jobs.items():
        if service is not None:
            register_check(name, service)
    # Include optional checks from a previous deployment even when disabled here.
    recoverable = frozenset(jobs) | {RECOVER, PRUNE}

    @app.periodic(cron="* * * * *")
    @app.task(name=RECOVER, queue=CONTROL_QUEUE, queueing_lock=RECOVER)
    async def recover_stalled_jobs(timestamp: int) -> None:
        # No execution lock on maintenance: an abandoned maintenance job must
        # not prevent the next one from recovering it. Queueing still coalesces.
        # Only our checks are restart-safe; leave unrelated jobs untouched.
        stalled = await app.job_manager.get_stalled_jobs(queue=CONTROL_QUEUE)
        for job in stalled:
            if job.task_name in recoverable:
                try:
                    # Requeueing would conflict with a fresh pending tick's
                    # queueing lock. Retain the failed check and let the next
                    # tick scan durable domain state. This is not agent exit.
                    await app.job_manager.finish_job(job, status=Status.FAILED, delete_job=False)
                    logger.warning("Recovered abandoned background check", job_id=job.id, task=job.task_name)
                except procrastinate.exceptions.ConnectorException:
                    # Another maintainer or the original worker may have
                    # finished it since the scan. Surface actual DB failures.
                    if job.id is None:  # a job read back from the queue always has one
                        raise
                    try:
                        status = await app.job_manager.get_job_status_async(job.id)
                    except procrastinate.exceptions.NoResult:
                        continue  # Successful checks are deleted on completion.
                    if status in (Status.DOING, Status.TODO):
                        raise

    @periodic(PRUNE, 3600)
    async def prune_jobs(timestamp: int) -> None:
        await app.job_manager.delete_old_jobs(
            nb_hours=168, queue=CONTROL_QUEUE,
            include_failed=True, include_cancelled=True, include_aborted=True,
        )

    return app


async def run_worker(root_dir: str | None = None) -> None:
    settings = AppSettings.from_env()
    worker_conninfo()  # Reject non-PostgreSQL storage before startup repairs.
    plane = build_control_plane(Path(root_dir) if root_dir else DEFAULT_RELAY_DATA_DIR, settings)
    worker = create_worker_app(plane.workers)
    async with worker.open_async():
        if not await worker.check_connection_async():
            raise RuntimeError("Procrastinate schema is missing; run relay worker-schema first.")
        # Periodic checks run through Procrastinate. Queue hints come through
        # PostgreSQL and share the same durable claim as the scheduler sweep.
        async with plane.lifespan("worker"):
            await worker.run_worker_async()


async def apply_worker_schema() -> None:
    """Explicit, idempotent initial schema install, separate from API startup.

    Procrastinate owns its tables/functions; Relay's Alembic metadata does not.
    Package upgrades need Procrastinate's supplied SQL migrations.
    """
    app = procrastinate.App(connector=procrastinate.PsycopgConnector(conninfo=worker_conninfo()))
    async with app.open_async():
        if not await app.check_connection_async():
            await app.schema_manager.apply_schema_async()
