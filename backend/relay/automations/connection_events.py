"""Read provider metadata outside the scheduler transaction. Commit a poll
checkpoint and pending event together, only while the same grant still exists.
"""

import asyncio
from datetime import UTC, datetime
from email.utils import parseaddr
from typing import Any

from loguru import logger

from ..connections import mail, providers
from ..core.connections import ConnectionError
from ..persistence.connection.polls import claim_poll, finish_poll
from ..persistence.engine import store_transaction
from .model import connection_grant, is_active
from .service import AutomationService, lock_automation_state


def matches_filter(trigger: dict[str, Any], *, sender: str = "", labels: tuple[str, ...] = ()) -> bool:
    if trigger["on"] == "new_mail":
        return not trigger.get("sender") or parseaddr(sender)[1].casefold() == trigger["sender"].casefold()
    return not trigger.get("label") or trigger["label"] in labels


def observe(provider: str, token: str, state: dict[str, Any], now: datetime) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    trigger = state["trigger"]
    since = state.get("since")
    next_state = {"trigger": trigger, "since": now.isoformat()}
    matches: list[dict[str, Any]] = []
    filtered = 0
    if trigger["on"] == "new_mail":
        if since:
            cutoff = state.get("cutoff", now.isoformat())
            messages, cursor = mail.inbox_since(provider, token, since, state.get("cursor"))
            next_state = ({"trigger": trigger, "since": since, "cursor": cursor, "cutoff": cutoff}
                          if cursor else {"trigger": trigger, "since": cutoff})
            for message in messages:
                if datetime.fromisoformat(since) < datetime.fromisoformat(message["receivedAt"]) <= datetime.fromisoformat(cutoff):
                    if not matches_filter(trigger, sender=message["sender"]):
                        filtered += 1
                        continue
                    matches.append({"receivedAt": message["receivedAt"], "sender": message["sender"][:160],
                                    "subject": message["subject"][:160]})
        return {**next_state, "filtered": filtered}, matches

    issues = providers.recent_issues(token, trigger["resource"])
    previous = state.get("states", {})
    states = {}
    for issue in issues:
        if "pull_request" in issue:
            continue
        number = str(int(issue["number"]))
        status = issue["state"]
        states[number] = status
        if not since:
            continue
        if trigger["on"] == "new_issue":
            if number in previous or datetime.fromisoformat(issue["created_at"]) <= datetime.fromisoformat(since):
                continue
        elif number not in previous or previous[number] == status:
            continue
        labels = tuple(label["name"] for label in issue.get("labels", [])
                       if isinstance(label, dict) and isinstance(label.get("name"), str))
        if not matches_filter(trigger, labels=labels):
            filtered += 1
            continue
        matches.append({"number": int(number), "state": status, "repository": trigger["resource"]})
    return {**next_state, "states": states, "filtered": filtered}, matches


class ConnectionPoller:
    interval_seconds = 15

    def __init__(self, automations: AutomationService):
        self.service = automations
        self.engine = automations.task_store.engine
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def tick(self) -> None:
        for _ in range(4):
            if self._stop.is_set():
                return
            now = datetime.now(UTC)
            row = claim_poll(self.engine, now.timestamp())
            if not row:
                return
            try:
                self._poll(row, now)
            except Exception:  # noqa: BLE001 - a failed claim expires without consuming the checkpoint
                logger.warning("Connection poll failed", routine_id=row["target_id"])

    def _poll(self, row: dict[str, Any], now: datetime) -> None:
        service = self.service
        connections = service.connections
        if not connections:
            return
        owner, target = row["owner_user_id"], row["target_id"]
        state = row["poll_state"]
        trigger = state["trigger"]
        task = service.firing._load(target)
        if not task or not is_active(task) or trigger not in task.get("routineTriggers", []):
            with store_transaction(self.engine) as conn:
                finish_poll(conn, row, now.timestamp() + 60 if task else None, {"trigger": trigger})
            return
        connection_id = trigger["connectionId"]
        token = None
        try:
            effective = connections.check_target(owner, "automation", target)
            grant = connection_grant(task, effective)
            if not grant or grant["id"] != row["id"] or task.get("ownerUserId") != owner:
                return
            record = connections._connection(owner, connection_id)
            token = connections.token(owner, connection_id)
            checkpoint, matches = observe(record["provider"], token, state, now)
        except ConnectionError as error:
            if token and error.code == "connection_reconnect_required":
                connections._unavailable(owner, record, token)
            connections.store.record_use(owner, row["id"], error.code)
            if error.status >= 500 or error.status == 429:
                with store_transaction(self.engine) as conn:
                    finish_poll(conn, row, row["lease"], {**state, "lastErrorAt": now.isoformat()})
                return
            with store_transaction(self.engine) as conn:
                lock_automation_state(conn)
                current = service.task_store.get_task_record(target, for_update=True)
                if is_active(current) and finish_poll(conn, row, now.timestamp() + 60, {**state, "lastErrorAt": now.isoformat()}):
                    service.firing.pause(target, "connection_unavailable", "Reconnect a required service before resuming.")
            return
        with store_transaction(self.engine) as conn:
            lock_automation_state(conn)
            current = service.task_store.get_task_record(target, for_update=True)
            if not is_active(current) or trigger not in current.get("routineTriggers", []):
                return
            delay = 15 if checkpoint.get("cursor") else 60
            if not finish_poll(conn, row, now.timestamp() + delay, {
                **checkpoint, "checkedAt": now.isoformat(), "matched": len(matches),
            }):
                return
            connections.store.record_use(owner, row["id"], "ok")
            for summary in matches:
                service.automation_store.mark_pending(target, {"eventType": "connection", "depth": 0,
                    "trigger": trigger, "grantId": row["id"], "summary": summary}, now)

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="relay-connection-polls")

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(self.tick)
            except Exception:  # noqa: BLE001 - transient storage errors retry on the next tick
                logger.exception("Connection polling failed")
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            await self._task
            self._task = None
