"""Manual local PostgreSQL workload probe; no timing thresholds or agent execution.

Run with RELAY_BENCHMARK_DATABASE_URL pointing explicitly at a loopback test
PostgreSQL. Each dataset gets a freshly migrated, owned scratch schema, removed
in finally. ASGI requests exercise real authentication/routes/store queries;
network/proxy overhead and autonomous background loops are outside this probe.
Use --separate-worker to give the Automation tick its own process and pool.
"""

from __future__ import annotations

import argparse
import asyncio
from collections import Counter, defaultdict
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
import json
import math
import os
from pathlib import Path
import platform
import re
import secrets
import sys
from tempfile import TemporaryDirectory
from threading import Lock
import time
from uuid import uuid4

from alembic import command
from alembic.config import Config
import httpx
from loguru import logger
from sqlalchemy import create_engine, event, func, select, text
from sqlalchemy.engine import make_url

from relay.api.admin.dashboard import DASHBOARD_CACHE
from relay.app import create_app
from relay.automations.service import AutomationService
from relay.persistence.automation.store import insert_outbox_rows
from relay.persistence.engine import store_transaction
from relay.persistence.events import relay_event
from relay.persistence.tables.automations import automation_outbox
from relay.persistence.tables.tasks import tasks as task_rows


try:
    import resource
except ImportError:
    resource = None

SCOPE: ContextVar[str] = ContextVar("probe_scope", default="setup")
PATHS = {
    "threads": "/api/v1/threads?view=summary&limit=100",
    "tasks": "/api/v1/tasks?view=summary&limit=100",
    "automations": "/api/v1/tasks?view=summary&scope=automations&layout=list",
    "workspaceActivity": "/api/v1/workspace/brief?view=activity&threadLimit=20",
    "issues": "/api/v1/tasks?view=summary&scope=issues&layout=list",
    "artifacts": "/api/v1/artifacts?limit=50",
    "sessionMetrics": "/api/v1/admin/dashboard/sessions",
    "tokenMetrics": "/api/v1/admin/dashboard/tokens?tz=America/New_York",
}


def distribution(values: list[float]) -> dict[str, float | int]:
    if not values:
        return {"samples": 0}
    ordered = sorted(values)
    return {
        "samples": len(values),
        "p50": round(ordered[math.ceil(len(values) * 0.5) - 1], 3),
        "p95": round(ordered[math.ceil(len(values) * 0.95) - 1], 3),
        "max": round(ordered[-1], 3),
    }


@contextmanager
def environment(values: dict[str, str]):
    previous = {key: os.environ.get(key) for key in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


@contextmanager
def schema(base: str):
    parsed = make_url(base)
    if (
        parsed.get_backend_name() != "postgresql"
        or parsed.host not in {"localhost", "127.0.0.1", "::1"}
        or parsed.query
    ):
        raise ValueError("Probe requires an explicit loopback PostgreSQL URL without query parameters.")
    name = f"relay_bench_{uuid4().hex}"
    admin = create_engine(base)
    with admin.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{name}"'))
    scoped = parsed.update_query_dict({"options": f"-csearch_path={name}"}).render_as_string(hide_password=False)
    try:
        yield scoped
    finally:
        with admin.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{name}" CASCADE'))
        admin.dispose()


class Traffic:
    """Observe SQL traffic and connection pool use."""

    def __init__(self, engine):
        self.engine = engine
        self.lock = Lock()
        self.original = engine.pool.connect
        self.clear()

        def acquire():
            start = time.perf_counter()
            try:
                return self.original()
            finally:
                with self.lock:
                    self.pool_ms[SCOPE.get()].append((time.perf_counter() - start) * 1000)

        self.acquire = acquire

    def clear(self):
        self.pool_ms: dict[str, list[float]] = defaultdict(list)
        self.queries: Counter[str] = Counter()
        self.select_rows: Counter[str] = Counter()
        self.active = self.peak = 0

    def query(self, *args):
        with self.lock:
            self.queries[SCOPE.get()] += 1

    def result(self, _conn, cursor, statement, *_args):
        if statement.lstrip().upper().startswith(("SELECT", "WITH")) and cursor.rowcount >= 0:
            with self.lock:
                self.select_rows[SCOPE.get()] += cursor.rowcount

    def checkout(self, *args):
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)

    def checkin(self, *args):
        with self.lock:
            self.active -= 1

    def __enter__(self):
        self.engine.pool.connect = self.acquire
        for kind, callback in (
            ("before_cursor_execute", self.query),
            ("after_cursor_execute", self.result),
            ("checkout", self.checkout),
            ("checkin", self.checkin),
        ):
            event.listen(self.engine, kind, callback)
        return self

    def __exit__(self, *args):
        self.engine.pool.connect = self.original
        for kind, callback in (
            ("before_cursor_execute", self.query),
            ("after_cursor_execute", self.result),
            ("checkout", self.checkout),
            ("checkin", self.checkin),
        ):
            event.remove(self.engine, kind, callback)


def seed(app, owner: str, *, threads: int, tasks: int, history: int, routines: int):
    ctx = app.state.context
    ctx.task_store.emit_automation_events = ctx.session_store.emit_automation_events = False
    engine = ctx.session_store.engine
    for index in range(tasks):
        ctx.task_store.create_task({"title": f"Probe task {index}", "ownerUserId": owner})
    for index in range(threads):
        with store_transaction(engine):
            session = ctx.session_store.create_session(
                {"taskGoal": f"Probe thread {index}", "workspacePath": "/probe", "ownerUserId": owner}
            )
            sid = session["id"]
            ctx.session_store.append_event(sid, relay_event("agent.started", sid, {"runId": "probe", "agent": "codex"}))
            for sequence in range(history):
                ctx.session_store.append_event(
                    sid,
                    relay_event(
                        "agent.output",
                        sid,
                        {
                            "runId": "probe",
                            "agent": "codex",
                            "stream": "stdout",
                            "text": "x" * 4096,
                            "sequence": sequence,
                        },
                    ),
                    hydrate_events=False,
                )
            ctx.session_store.append_event(
                sid,
                relay_event(
                    "agent.completed",
                    sid,
                    {
                        "runId": "probe",
                        "agent": "codex",
                        "status": "completed",
                        "exitCode": 0,
                        "agentLog": "completed",
                        "tokenUsage": {"input": 10, "output": 5, "cache": 2, "total": 17},
                    },
                ),
                hydrate_events=False,
            )
            ctx.session_store.create_artifact(
                sid,
                {
                    "kind": "workspace_file",
                    "title": "Probe artifact",
                    "path": f"result-{index}.txt",
                    "body": "probe",
                },
            )
    target = str(uuid4())
    for index in range(routines):
        ctx.task_store.create_task(
            {
                "title": f"Probe automation {index}",
                "ownerUserId": owner,
                "isRoutine": True,
                "routineState": "active",
                "assignedAgent": "codex",
                "assignedAgentId": target,
                "routineTriggers": [{"kind": "task_event", "on": "status_changed", "filters": {"toStatus": "blocked"}}],
            }
        )
    with engine.begin() as conn:
        for table in (
            "tasks",
            "sessions",
            "session_events",
            "session_run_token_usage",
            "session_workspace_files",
            "automation_state",
        ):
            conn.execute(text(f"ANALYZE {table}"))


def broadcast_ticks(app, traffic: Traffic, owner: str) -> dict:
    token = SCOPE.set("automation")
    try:
        ctx = app.state.context
        with ctx.session_store.engine.begin() as conn:
            insert_outbox_rows(conn, [{
                "kind": "task_event", "event_type": "task.status_changed", "depth": 0,
                "payload": {"subject": {"ownerUserId": owner}, "to": "blocked"},
            }])
        service = AutomationService(
            task_store=ctx.task_store, session_store=ctx.session_store, automation_store=ctx.automation_store,
            project_store=ctx.project_store, connections=ctx.connections, batch=25,
        )
        tick_ms, fired = [], []
        for _ in range(10000):
            start = time.perf_counter()
            fired.append(service.tick(datetime.now(UTC)))
            tick_ms.append((time.perf_counter() - start) * 1000)
            if not outbox_pending(ctx.session_store.engine):
                return {
                    "ticks": len(tick_ms), "tickLatencyMs": distribution(tick_ms), "fired": sum(fired),
                    "maxFiredPerTick": max(fired, default=0), "queries": traffic.queries["automation"],
                    "poolAcquisitionMs": distribution(traffic.pool_ms["automation"]),
                    "peakCheckedOut": traffic.peak,
                }
        raise RuntimeError("Probe broadcast did not finish")
    finally:
        SCOPE.reset(token)


def worker_main(owner: str) -> None:
    logger.disable("relay")
    url = make_url(os.environ["RELAY_DATABASE_URL"])
    if (
        url.get_backend_name() != "postgresql" or url.host not in {"localhost", "127.0.0.1", "::1"}
        or not re.fullmatch(r"-csearch_path=relay_bench_[0-9a-f]{32}", str(url.query.get("options", "")))
    ):
        raise RuntimeError("Probe worker requires its disposable loopback schema")
    with TemporaryDirectory(prefix="relay-probe-worker-") as root:
        app = create_app(root, background_mode="external")
        engine = app.state.context.session_store.engine
        try:
            with engine.connect():
                pass
            with Traffic(engine) as traffic:
                print("ready", flush=True)
                if sys.stdin.readline().strip() != "start":
                    raise RuntimeError("Probe worker did not receive the start signal")
                print(json.dumps(broadcast_ticks(app, traffic, owner)), flush=True)
        finally:
            engine.dispose()


async def start_worker(owner: str):
    worker = await asyncio.create_subprocess_exec(
        sys.executable, str(Path(__file__).resolve()), "--automation-worker", owner,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )
    try:
        ready = await asyncio.wait_for(worker.stdout.readline(), timeout=30)
        if ready != b"ready\n":
            raise RuntimeError("Probe worker could not initialize")
        return worker
    except BaseException:
        if worker.returncode is None:
            worker.terminate()
            await worker.wait()
        raise


async def finish_worker(worker):
    stdout, _ = await worker.communicate(b"start\n")
    if worker.returncode:
        raise RuntimeError(f"Probe worker exited {worker.returncode}")
    return json.loads(stdout)


async def phase(client, app, traffic, *, owner: str, concurrency: int, requests: int, automated: bool, separate_worker: bool = False):
    traffic.clear()
    DASHBOARD_CACHE.clear()
    latencies: dict[str, list[float]] = defaultdict(list)
    sizes: dict[str, list[int]] = defaultdict(list)
    statuses: Counter[int] = Counter()
    gate = asyncio.Semaphore(concurrency)
    stop = asyncio.Event()
    lag: list[float] = []

    async def monitor():
        while not stop.is_set():
            due = time.perf_counter() + 0.005
            await asyncio.sleep(0.005)
            lag.append(max(0, time.perf_counter() - due) * 1000)

    async def request(index):
        name = list(PATHS)[index % len(PATHS)]
        async with gate:
            token = SCOPE.set(name)
            start = time.perf_counter()
            try:
                response = await client.get(PATHS[name])
                latencies[name].append((time.perf_counter() - start) * 1000)
                sizes[name].append(len(response.content))
                statuses[response.status_code] += 1
                if response.status_code != 200:
                    raise RuntimeError(f"Probe request {name} returned {response.status_code}")
            finally:
                SCOPE.reset(token)

    worker = await start_worker(owner) if automated and separate_worker else None
    ticker = asyncio.create_task(monitor())
    background = None
    automation = {"ticks": 0, "fired": 0}
    if worker is not None:
        background = asyncio.create_task(finish_worker(worker))
    elif automated:
        background = asyncio.create_task(asyncio.to_thread(broadcast_ticks, app, traffic, owner))
    start = time.perf_counter()
    try:
        outcomes = await asyncio.gather(*(request(index) for index in range(requests)), return_exceptions=True)
        http_seconds = time.perf_counter() - start
        stop.set()
        if background:
            automation = await background
        errors = [result for result in outcomes if isinstance(result, BaseException)]
        if errors:
            raise RuntimeError(f"{len(errors)} probe requests failed") from errors[0]
    finally:
        stop.set()
        await ticker
        if background and not background.done():
            await asyncio.gather(asyncio.shield(background), return_exceptions=True)
    if traffic.active:
        raise RuntimeError("A measured operation left a checked-out connection")
    return {
        "concurrency": concurrency,
        "requests": requests,
        "httpSeconds": round(http_seconds, 3),
        "httpRequestsPerSecond": round(requests / http_seconds, 2),
        "statusCounts": dict(statuses),
        "eventLoopDelayMs": distribution(lag),
        "peakCheckedOut": traffic.peak,
        "operations": {
            name: {
                "latencyMs": distribution(values),
                "decodedResponseBytes": distribution(sizes[name]),
                "queries": traffic.queries[name],
                "selectRows": traffic.select_rows[name],
                "poolAcquisitionMs": distribution(traffic.pool_ms[name]),
            }
            for name, values in latencies.items()
        },
        "automation": automation,

    }


def outbox_pending(engine):
    with engine.connect() as conn:
        return conn.scalar(select(automation_outbox.c.id).limit(1)) is not None


async def dataset(url, *, scale: int, requests: int, pool_size: int, overflow: int, separate_worker: bool):
    overrides = {
        "RELAY_DATABASE_URL": url,
        "RELAY_DB_POOL_SIZE": str(pool_size),
        "RELAY_DB_MAX_OVERFLOW": str(overflow),
        "RELAY_DB_POOL_TIMEOUT_SECONDS": "5",
        "RELAY_TASK_SCHEDULER_ENABLED": "0",
        "RELAY_STARTUP_REPAIRS": "0",
        "RELAY_BLOB_STORE": "database",
        "RELAY_WAITLIST_ENABLED": "0",
        "RELAY_CHANNELS_ENABLED": "0",
        "RELAY_ADMIN_TOKEN": secrets.token_urlsafe(32),
        "RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID": "",
        "RELAY_MAIL_CLOUDFLARE_API_TOKEN": "",
        "RELAY_MAIL_FROM": "",
    }
    with environment(overrides), TemporaryDirectory(prefix="relay-probe-") as root:
        backend = Path(__file__).resolve().parents[2]
        config = Config(str(backend / "alembic.ini"))
        config.set_main_option("script_location", str(backend / "migrations"))
        command.upgrade(config, "head")
        app = create_app(root, background_mode="external")
        engine = app.state.context.session_store.engine
        try:
            with engine.connect() as conn:
                server_version = conn.scalar(text("SHOW server_version"))
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://probe.local") as client:
                password = secrets.token_urlsafe(24)
                response = await client.post(
                    "/api/v1/auth/bootstrap",
                    json={"token": overrides["RELAY_ADMIN_TOKEN"], "username": "probe", "email": "probe@example.com", "password": password},
                )
                response.raise_for_status()
                response = await client.post("/api/v1/auth/login", json={"username": "probe", "password": password})
                response.raise_for_status()
                owner = response.json()["user"]["userId"]
                counts = {"threads": 25 * scale, "tasks": 100 * scale, "history": 20, "routines": 100 * scale}
                print(f"Seeding scale {scale}: {counts}", file=sys.stderr, flush=True)
                await asyncio.to_thread(seed, app, owner, **counts)
                with ExitStack() as stack:
                    for _ in range(pool_size):
                        stack.enter_context(engine.connect())
                for path in PATHS.values():
                    (await client.get(path)).raise_for_status()
                with Traffic(engine) as traffic:
                    results = []
                    for concurrency, automated in ((1, False), (8, False), (16, False), (16, True)):
                        print(f"Measuring scale {scale}, concurrency {concurrency}, Automation {automated}", file=sys.stderr, flush=True)
                        results.append(
                            await phase(
                                client,
                                app,
                                traffic,
                                owner=owner,
                                concurrency=concurrency,
                                requests=requests,
                                automated=automated, separate_worker=separate_worker,
                            )
                        )
                with engine.connect() as conn:
                    single_run_parents = (
                        select(task_rows.c.automation_id)
                        .where(task_rows.c.automation_id.is_not(None))
                        .group_by(task_rows.c.automation_id)
                        .having(func.count() == 1)
                    )
                    single_occurrence = conn.scalar(select(func.count()).select_from(single_run_parents.subquery()))
                if results[-1]["automation"]["fired"] != counts["routines"] or single_occurrence != counts["routines"]:
                    raise RuntimeError("Probe broadcast did not create exactly one occurrence per routine")
                return {
                    "scale": scale,
                    "fixture": counts,
                    "applicationPoolCapacity": pool_size + overflow,
                    "separateWorker": separate_worker,
                    "poolSize": pool_size,
                    "maxOverflow": overflow,
                    "postgresVersion": server_version,
                    "verifiedSingleOccurrenceRoutines": single_occurrence,
                    "phases": results,
                }
        finally:
            engine.dispose()


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--automation-worker":
        worker_main(sys.argv[2])
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--requests", type=int, default=150)
    parser.add_argument("--pool-size", type=int, default=2)
    parser.add_argument("--overflow", type=int, default=1)
    parser.add_argument("--scales", type=int, nargs="+", default=[1, 5])
    parser.add_argument("--separate-worker", action="store_true")
    args = parser.parse_args()
    if args.requests < 5 or min(args.pool_size, args.overflow) < 1 or any(scale < 1 for scale in args.scales):
        parser.error("requests must be >= 5; scales and pool settings must be positive")
    base = os.environ.get("RELAY_BENCHMARK_DATABASE_URL")
    if not base:
        parser.error("set RELAY_BENCHMARK_DATABASE_URL explicitly to a local test PostgreSQL")
    logger.disable("relay")
    results = []
    for scale in args.scales:
        with schema(base) as url:
            results.append(
                asyncio.run(
                    dataset(url, scale=scale, requests=args.requests, pool_size=args.pool_size, overflow=args.overflow,
                            separate_worker=args.separate_worker)
                )
            )
    args.output.write_text(
        json.dumps(
            {
                "runAt": datetime.now(UTC).isoformat(),
                "python": platform.python_version(),
                "system": platform.system(),
                "processPeakRss": {
                    "value": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                    "unit": "bytes" if sys.platform == "darwin" else "KiB",
                }
                if resource
                else None,
                "machine": platform.machine(),
                "transport": "in-process ASGI",
                "tickIntervalMs": 5,
                "datasets": results,
            },
            indent=2,
        )
        + "\n"
    )
    print(f"Wrote {args.output}")


if __name__ == "__main__":
    main()
