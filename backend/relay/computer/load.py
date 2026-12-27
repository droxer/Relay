"""Latest live reading per personal Computer, confined to the app event loop."""

import asyncio
import hashlib
import json
import time
from collections import OrderedDict
from collections.abc import Callable
from typing import Any

from ..core.computer_identity import computer_id
from ..daemon_registry.credentials import daemon_node_token_matches
from ..persistence.engine import publish_database_notification
from ..persistence.protocols import DaemonStore
from ..realtime.event_notifier import CONTROL_PLANE_NOTIFICATION_CHANNEL
from .access import is_personal_computer

PREFIX = "computer-load:"
TTL_MS = 15_000
MAX_KEYS = 4096
WATCH_MS = 30_000


def _viewer(user_id: str) -> str:
    return hashlib.sha256(f"watch:{user_id}".encode()).hexdigest()


def valid_load(value: Any) -> bool:
    if not isinstance(value, dict) or value.keys() - {"memoryPressure"} != {"cpuPercent", "usedBytes", "totalBytes"}:
        return False
    cpu, used, total = value["cpuPercent"], value["usedBytes"], value["totalBytes"]
    return (
        isinstance(value.get("memoryPressure", False), bool)
        and type(cpu) in (float, int) and 0 <= cpu <= 100
        and type(used) is int and type(total) is int
        and 0 < total < 2**53 and 0 <= used <= total
    )


def _key(node: dict[str, Any]) -> str:
    identity = json.dumps([node["userId"], node["id"], computer_id(node), node.get("credentialVersion")])
    return hashlib.sha256(identity.encode()).hexdigest()


def authorize_load(store: DaemonStore, node_id: str, token: str | None) -> tuple[str, str]:
    node = store.get_load_reporter(node_id)
    if not node or not daemon_node_token_matches(node, token):
        raise PermissionError
    if not is_personal_computer(node) or node.get("status") in ("deleted", "stopped"):
        raise PermissionError
    return _key(node), node["userId"]


def broadcast(engine: Any, message: str) -> None:
    with engine.begin() as conn:
        publish_database_notification(conn, engine, CONTROL_PLANE_NOTIFICATION_CHANNEL, message)


def now_ms() -> int:
    return time.time_ns() // 1_000_000


class ComputerLoads:
    def __init__(self, notify: Callable[[str], None] | None = None) -> None:
        self.notify = notify
        self._watchers: OrderedDict[str, tuple[int, asyncio.TimerHandle]] = OrderedDict()
        self._latest: OrderedDict[str, tuple[int, dict[str, Any], asyncio.TimerHandle]] = OrderedDict()

    def watched(self, user_id: str) -> bool:
        watch = self._watchers.get(_viewer(user_id))
        return watch is not None and 0 <= now_ms() - watch[0] < WATCH_MS

    def watch(self, user_id: str) -> str | None:
        # Share demand across replicas at most once per half-window, even
        # when several tabs request the same owner's Computers every 5s.
        key = _viewer(user_id)
        now = now_ms()
        previous = self._watchers.get(key)
        if previous is not None and 0 <= now - previous[0] < WATCH_MS // 2:
            return None
        message = PREFIX + json.dumps([key, now, "watch"])
        self.accept(message)
        return message

    def publish(self, key: str, value: dict[str, Any]) -> str:
        message = PREFIX + json.dumps([key, now_ms(), value])
        self.accept(message)
        return message

    def accept(self, message: str) -> None:
        if not message.startswith(PREFIX) or len(message) > 512:
            return
        try:
            key, stamp, load = json.loads(message[len(PREFIX):])
        except (ValueError, TypeError, RecursionError):
            return
        if not isinstance(key, str) or len(key) != 64 or type(stamp) is not int:
            return
        if load == "watch":
            remaining = WATCH_MS - (now_ms() - stamp)
            previous = self._watchers.get(key)
            if not 0 < remaining <= WATCH_MS or (previous and previous[0] >= stamp):
                return
            if previous:
                previous[1].cancel()
            elif len(self._watchers) >= MAX_KEYS:
                self._watchers.popitem(last=False)[1][1].cancel()
            timer = asyncio.get_running_loop().call_later(remaining / 1000, self._watchers.pop, key, None)
            self._watchers[key] = stamp, timer
            self._watchers.move_to_end(key)
            return
        if not valid_load(load):
            return
        remaining = TTL_MS - (now_ms() - stamp)
        if not 0 < remaining <= TTL_MS:
            return
        current = self._latest.get(key)
        if current:
            if current[0] >= stamp:
                return
            current[2].cancel()
        elif len(self._latest) >= MAX_KEYS:
            self._latest.popitem(last=False)[1][2].cancel()
        timer = asyncio.get_running_loop().call_later(remaining / 1000, self._latest.pop, key, None)
        self._latest[key] = stamp, load, timer
        self._latest.move_to_end(key)

    def read(self, node: dict[str, Any]) -> dict[str, Any] | None:
        item = self._latest.get(_key(node))
        if item and 0 <= (age := now_ms() - item[0]) < TTL_MS:
            return {**item[1], "ageMs": age}
        return None

    def close(self) -> None:
        for _, _, timer in self._latest.values():
            timer.cancel()
        self._latest.clear()
        for _, timer in self._watchers.values():
            timer.cancel()
        self._watchers.clear()
