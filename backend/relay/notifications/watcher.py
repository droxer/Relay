"""Turn computer liveness and client-version changes into notifications.

A computer's online state is derived from its last heartbeat at read time, so
there is no write to hook: this loop observes every computer on an interval
and records what it saw in ``notification_watch_state``. A notice is written
only when that record moves, through a compare-and-set, so every replica may
run the loop and each transition is still announced once.

The first sighting of a computer only records its liveness — a backend
restart is not news. Going offline is announced only once this process has
seen the computer offline for ``offline_confirm_seconds``: a network blip or a
backend outage (every heartbeat looks stale until daemons reconnect, within
10 s) is not news either. An outdated client is announced on first sighting,
since a deploy that makes existing computers outdated is exactly the news.

The outdated state records which capabilities were missing and only grows or
clears when the computer itself advertises them, so during a rolling deploy a
replica that knows fewer capabilities cannot flip it back and forth.
The personal Computer's release state separately records the highest version
announced, surviving a rollback and a subsequent redeploy.
"""

from __future__ import annotations

import asyncio
import os
import time
from collections.abc import Callable
from datetime import datetime, timedelta, UTC
from typing import Any
from types import SimpleNamespace

from loguru import logger

from ..core.daemon_capabilities import DAEMON_NODE_CAPABILITIES, missing_capabilities
from ..core.client_version import client_update_available, client_version_key
from ..core.computer_identity import computer_id
from ..core.timestamps import iso_epoch_ms
from ..computer.transport import record_communication_loss
from ..persistence.notification.store import WatchTransition
from .rules import client_outdated_rows, computer_status_rows

ONLINE_PREFIX = "computer-online:"
OUTDATED_PREFIX = "client-outdated:"
RELEASE_PREFIX = "client-release:"
OUTDATED_STATE = "outdated:"
CURRENT_STATE = "current"
RETENTION = timedelta(days=90)
PRUNE_EVERY_SECONDS = 3600.0
# Longer than a daemon's 10 s reconnect ceiling, with room for a slow restart.
OFFLINE_CONFIRM_SECONDS = 60.0
STOP_TIMEOUT_SECONDS = 30.0
WATCH_PAGE_SIZE = 100


def recipient_id(account: dict[str, Any]) -> str:
    """The id an Account's notices are filed under: its User, else itself
    (a bootstrap admin may have no User)."""
    return str(account.get("userId") or account["id"])


def node_online_state(node: dict[str, Any]) -> str:
    return "online" if node.get("online") and node.get("status") != "stopped" else "offline"


def outdated_state(missing: set[str]) -> str:
    return OUTDATED_STATE + ",".join(sorted(missing)) if missing else CURRENT_STATE


def recorded_missing(state: str | None) -> set[str] | None:
    """The capabilities a recorded outdated state names; None unless outdated."""
    if not state or not state.startswith(OUTDATED_STATE):
        return None
    return {item for item in state[len(OUTDATED_STATE):].split(",") if item}


class ComputerNotificationWatcher:
    def __init__(
        self, registry: Any, auth_store: Any, store: Any, *, interval_seconds: float = 15.0,
        offline_confirm_seconds: float = OFFLINE_CONFIRM_SECONDS,
        known_capabilities: frozenset[str] = DAEMON_NODE_CAPABILITIES,
        clock: Any = time.monotonic,
        bundled_client_version: Callable[[], str | None] | None = None,
    ) -> None:
        self.registry = registry
        self.auth_store = auth_store
        self.store = store
        self.interval_seconds = interval_seconds
        self.offline_confirm_seconds = offline_confirm_seconds
        self.known_capabilities = known_capabilities
        self.clock = clock
        self.bundled_client_version = bundled_client_version
        self._stop = asyncio.Event()
        self._task: asyncio.Task | None = None
        self._last_prune = 0.0
        # When this process first saw each computer offline, still unannounced.
        self._offline_since: dict[str, float] = {}

    def recipients(self, node: dict[str, Any]) -> list[str]:
        """The computer's user, or every admin for shared hardware no user holds."""
        if node.get("userId"):
            return [str(node["userId"])]
        return sorted({
            recipient_id(account) for account in self.auth_store.list_accounts()
            if account.get("role") == "admin"
        })

    def tick(self) -> None:
        sweep_started = datetime.now(UTC)
        live: set[str] = set()
        release = self.bundled_client_version() if self.bundled_client_version else None
        prefixes = (ONLINE_PREFIX, OUTDATED_PREFIX, RELEASE_PREFIX) if self.bundled_client_version else (
            ONLINE_PREFIX, OUTDATED_PREFIX,
        )
        for page in self.registry.notification_node_pages(page_size=WATCH_PAGE_SIZE):
            nodes = [(node, computer_id(node)) for node in page]
            subjects = {
                subject
                for node, identity in nodes
                for subject in (ONLINE_PREFIX + node["id"], OUTDATED_PREFIX + node["id"], RELEASE_PREFIX + identity)
            }
            live.update(subjects)
            states = self.store.watch_states_for_subjects(subjects)
            self._observe_page(nodes, states, release)
        self._offline_since = {
            node_id: since for node_id, since in self._offline_since.items() if ONLINE_PREFIX + node_id in live
        }
        self.store.forget_missing_watch_subjects(
            live, prefixes, sweep_started=sweep_started, page_size=WATCH_PAGE_SIZE,
        )
        self._prune()

    def _observe_page(
        self, nodes: list[tuple[dict[str, Any], str]], states: dict[str, str], release: str | None,
    ) -> None:
        now = datetime.now(UTC).timestamp() * 1000
        daemon_store = getattr(self.registry, "daemon_store", None)
        offline: dict[str, float] = {}
        if daemon_store is not None:
            for node, _ in nodes:
                last_seen = iso_epoch_ms(node.get("lastSeenAt"))
                if (not node.get("online") and "durable-reports" in (node.get("capabilities") or [])
                    and last_seen is not None and now - last_seen >= 60_000):
                    offline[node["id"]] = last_seen
        summaries = {}
        if daemon_store is not None and offline:
            summaries = daemon_store.transport_summaries({identity for node, identity in nodes if node["id"] in offline})
        ctx = SimpleNamespace(daemon_store=daemon_store, notification_store=self.store, auth_store=self.auth_store)
        for node, identity in nodes:
            try:
                if daemon_store is not None and "durable-reports" in (node.get("capabilities") or []):
                    if node["id"] in offline and "communication" not in summaries.get(identity, {}).get("causes", []):
                        record_communication_loss(ctx, node, offline[node["id"]], now)
                else:
                    self._observe_online(node, states.get(ONLINE_PREFIX + node["id"]))
                release_subject = RELEASE_PREFIX + identity
                self._observe_client(node, states.get(OUTDATED_PREFIX + node["id"]), release,
                                     release_subject, states.get(release_subject))
            except Exception:  # noqa: BLE001 - a bad Computer must not skip the rest of the page
                logger.exception("Computer notification check failed", node_id=node.get("id"))

    def _observe_online(self, node: dict[str, Any], previous: str | None) -> None:
        current = node_online_state(node)
        if current == "online":
            self._offline_since.pop(node["id"], None)
        if previous == current:
            return
        if current == "offline" and previous is not None:
            since = self._offline_since.setdefault(node["id"], self.clock())
            if self.clock() - since < self.offline_confirm_seconds:
                return
        rows = computer_status_rows(node, self.recipients(node), previous, current) if previous else []
        if self.store.claim_transition(ONLINE_PREFIX + node["id"], previous, current, rows) and rows:
            logger.info("Computer status notification", node_id=node["id"], status=current)

    def _observe_client(
        self, node: dict[str, Any], previous: str | None, release: str | None,
        release_subject: str, previous_release: str | None,
    ) -> None:
        transitions: list[WatchTransition] = []
        notify = False
        missing = set(missing_capabilities(node, self.known_capabilities))
        recorded = recorded_missing(previous)
        capability_key = OUTDATED_PREFIX + node["id"]
        if missing:
            combined = missing | (recorded or set())
            if combined != recorded:
                transitions.append((capability_key, previous, outdated_state(combined)))
                missing = combined
                notify = True
        elif previous != CURRENT_STATE and (recorded or set()) <= set(node.get("capabilities") or []):
            transitions.append((capability_key, previous, CURRENT_STATE))

        available_version = None
        if release is not None:
            release_key = client_version_key(release)
            announced_key = client_version_key(previous_release)
            if (
                release_key is not None
                and (announced_key is None or announced_key < release_key)
                and client_update_available(node, release_key)
            ):
                transitions.append((release_subject, previous_release, release))
                available_version = release
                notify = True

        if transitions:
            rows = client_outdated_rows(
                node, self.recipients(node), sorted(missing), available_version=available_version,
            ) if notify else []
            if self.store.claim_transitions(transitions, rows) and rows:
                logger.info("Outdated client notification", node_id=node["id"], available_version=available_version)

    def _prune(self) -> None:
        now = time.monotonic()
        if self._last_prune and now - self._last_prune < PRUNE_EVERY_SECONDS:
            return
        self._last_prune = now
        removed = self.store.prune(datetime.now(UTC) - RETENTION)
        if removed:
            logger.info("Pruned old notifications", count=removed)

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="relay-computer-notifications")

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(self.tick)
            except Exception:  # noqa: BLE001 - watch loop supervisor: one bad node or tick must not stop the watcher
                logger.exception("Computer notification tick failed; retrying")
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            try:
                # Let a tick finish its writes, but never hold shutdown hostage.
                await asyncio.wait_for(asyncio.shield(self._task), STOP_TIMEOUT_SECONDS)
            except TimeoutError:
                logger.warning("Computer notification tick still running at shutdown")
            self._task = None


def watch_interval_from_env() -> float:
    return max(1.0, float(os.environ.get("RELAY_NOTIFICATION_WATCH_INTERVAL_SECONDS", "15")))
