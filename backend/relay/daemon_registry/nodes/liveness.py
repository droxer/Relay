"""Node liveness and the live node view: lookups, monitoring, selection, authorization, and persisted liveness.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.
"""

from __future__ import annotations

import time
from collections import defaultdict
from collections.abc import Iterable, Iterator
from datetime import datetime
from typing import Any
from loguru import logger
from ...core.timestamps import iso_epoch_ms
from ...core.ids import now_iso
from ...core.models import (
    AGENT_NAMES,
)
from ...core.daemon_records import (
    DAEMON_NODE_DELETED_STATUS, NODE_POLL_DRAINED_AT, infer_node_location, node_finished_draining,
)
from ...core.daemon_capabilities import (
    client_outdated,
)
from ...core.client_version import client_update_available, client_version_key
from ..credentials import (
    daemon_node_token_matches,
    hash_daemon_node_token,
    sandbox_ui_token_matches,
)
from ..scheduling import (
    node_accepts_run,
    node_status_for_active_runs,
    workspace_paths_match,
)
from .. import config
from ..records import (
    DeletedDaemonNodeError,
    UnknownDaemonNodeError,
    daemon_active_run,
    public_sandbox_record,
)
from ..state import RegistryState


def _newest(key: str, *records: dict[str, Any]) -> dict[str, Any]:
    """The later of two ISO timestamps by epoch, not by string shape."""
    candidates = [(iso_epoch_ms(record.get(key)), record.get(key)) for record in records]
    dated = [(ms, value) for ms, value in candidates if ms is not None and value]
    if not dated:
        return {}
    return {key: max(dated)[1]}


def merge_node_observation(
    current: dict[str, Any] | None, persisted: dict[str, Any]
) -> dict[str, Any]:
    """Keep local heartbeat precision; configuration and drains come from storage.

    Missing optional settings mean cleared, so the persisted record replaces
    them. A drain is a control decision, not an older poll timestamp, and a
    registration clearing the poll also supersedes observations before it.
    """
    if not current:
        return dict(persisted)
    # Inventory is reported in-process at registration; it has no table
    # projection. Persisted optional settings below still replace clears.
    inventory: dict[str, Any] = {key: current[key] for key in (
        "agentInventory", "executorCapabilities"
    ) if key in current}
    refreshed = {
        **inventory,
        **persisted,
        **_newest("lastSeenAt", persisted, current),
        **_newest("updatedAt", persisted, current),
    }
    if persisted.get("lastPollAt") == NODE_POLL_DRAINED_AT:
        refreshed["lastPollAt"] = NODE_POLL_DRAINED_AT
    elif persisted.get("lastPollAt"):
        refreshed.update(_newest("lastPollAt", persisted, current))
    elif (iso_epoch_ms(current.get("lastPollAt")) or 0) > (iso_epoch_ms(persisted.get("updatedAt")) or 0):
        refreshed["lastPollAt"] = current["lastPollAt"]
    if current.get("retiredAt") or persisted.get("retiredAt"):
        refreshed["retiredAt"] = persisted.get("retiredAt") or current["retiredAt"]
        refreshed["status"] = persisted["status"] if persisted.get("retiredAt") else "stopped"
        refreshed["agents"] = current.get("agents", refreshed.get("agents"))
        return refreshed
    if not node_finished_draining(persisted) and (
        (iso_epoch_ms(current.get("lastSeenAt")) or 0) >= (iso_epoch_ms(persisted.get("lastSeenAt")) or 0)
    ):
        refreshed["status"] = current.get("status", persisted.get("status"))
        if current.get("lastError"):
            refreshed["lastError"] = current["lastError"]
        else:
            refreshed.pop("lastError", None)
    return refreshed


def merge_observation_fields(
    current: dict[str, Any], observed: dict[str, Any],
) -> dict[str, Any]:
    """A narrow observation never clears configuration it did not select."""
    refreshed = {**current, **{key: value for key, value in observed.items() if not key.startswith('_')}}
    refreshed.update(_newest('lastSeenAt', current, observed))
    refreshed.update(_newest('updatedAt', current, observed))
    if observed.get('lastPollAt') and observed['lastPollAt'] != NODE_POLL_DRAINED_AT:
        refreshed.update(_newest('lastPollAt', current, observed))
    if current.get('retiredAt'):
        refreshed['retiredAt'] = observed.get('retiredAt') or current['retiredAt']
    return refreshed


class NodeLivenessMixin(RegistryState):
    def get(self, sandbox_id: str) -> dict[str, Any] | None:
        if sandbox_id not in self.sandboxes:
            self._refresh_persisted_liveness(sandbox_id)
        # A deletion tombstone is bookkeeping, not a node: callers that look a
        # node up to act on it must see it as gone.
        return self._live_node(sandbox_id)

    def list_ready(
        self, *, user_id: str | None = None, ui_token: str | None = None,
    ) -> list[dict[str, Any]]:
        if user_id is not None:
            nodes = list(self._persisted_node_observations(self.daemon_store.list_nodes(user_id=user_id)))
        elif ui_token is not None:
            nodes = list(self._persisted_node_observations(self._nodes_for_ui_token(ui_token)))
        else:
            self._refresh_persisted_liveness()
            nodes = list(self.sandboxes.values())
        # Active runs only break ties between candidates. A singly scoped
        # credential or owner does not need a second read to pick its node.
        if len(nodes) < 2:
            return nodes
        scope = {node["id"] for node in nodes} if user_id is not None or ui_token is not None else None
        active_runs_by_node = self._active_runs_by_node(node_ids=scope)
        return sorted(
            nodes,
            key=lambda sandbox: self._selection_key(
                sandbox, active_runs_by_node.get(sandbox["id"], [])
            ),
        )

    def update_status(self, sandbox_id: str, patch: dict[str, Any]) -> None:
        sandbox = self.sandboxes.get(sandbox_id)
        if not sandbox:
            return
        next_patch = {k: v for k, v in patch.items() if v is not None}
        if sandbox.get("retiredAt"):
            next_patch["status"] = "stopped"
        if next_patch.get("status") in ("ready", "running"):
            next_patch["status"] = node_status_for_active_runs(
                {**sandbox, **next_patch},
                self.daemon_store.list_active_runs(sandbox_id),
            )
        updated = {**sandbox, **next_patch, "updatedAt": now_iso()}
        if "lastError" in patch and patch["lastError"] is None:
            updated.pop("lastError", None)
        persisted = self.daemon_store.mark_node_seen(
            sandbox_id, patch, polled=False if patch.get("status") == "stopped" else None,
        )
        if persisted and node_finished_draining(persisted):
            updated = merge_node_observation(updated, persisted)
        self.sandboxes[sandbox_id] = updated
        logger.debug("Daemon node status updated", sandbox_id=sandbox_id, status=updated.get("status"))

    def monitor_nodes(self) -> list[dict[str, Any]]:
        self._refresh_persisted_liveness()
        return self._monitor_node_records(tuple(self.sandboxes.values()))

    def notification_node_pages(self, *, page_size: int) -> Iterator[list[dict[str, Any]]]:
        after = None
        while True:
            records = self.daemon_store.notification_nodes_page(after=after, limit=page_size)
            if not records:
                return
            yield [
                {**node, "online": self._liveness(node)["online"]}
                for node in self._persisted_node_observations(records)
            ]
            if len(records) < page_size:
                return
            after = records[-1]["id"]

    def online_nodes_for_user(self, user_id: str) -> list[dict[str, Any]]:
        """Resolve live identities without loading active runs, queues or release metadata."""
        records = self.daemon_store.list_nodes(user_id=user_id)
        return [
            public_sandbox_record(node)
            for node in self._persisted_node_observations(records)
            if node.get("status") != DAEMON_NODE_DELETED_STATUS and self._liveness(node)["online"]
        ]

    def monitor_nodes_for_user(self, user_id: str, *, include_subscription_usage: bool = False) -> list[dict[str, Any]]:
        records = self.daemon_store.list_nodes(user_id=user_id)
        return self._monitor_persisted_scope(records, include_subscription_usage=include_subscription_usage)

    def monitor_nodes_for_placements(self, placements: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
        computers: set[str] = set()
        legacy: set[str] = set()
        for placement in placements:
            if computer := placement.get("computerId"):
                computers.add(computer)
            elif node := placement.get("daemonNodeId"):
                legacy.add(node)
        return self.monitor_nodes_for_computers(computers, legacy_node_ids=legacy)

    def monitor_nodes_for_computers(
        self, computer_ids: set[str], *, legacy_node_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        if not computer_ids and not legacy_node_ids:
            return []
        records = self.daemon_store.list_nodes_for_computers(computer_ids, legacy_node_ids or set())
        return self._monitor_persisted_scope(records)

    def _monitor_persisted_scope(
        self, records: list[dict[str, Any]], *, include_subscription_usage: bool = False,
    ) -> list[dict[str, Any]]:
        return self._monitor_node_records(
            self._persisted_node_observations(records), scoped=True, include_subscription_usage=include_subscription_usage,
        )

    def _persisted_node_observations(self, records: list[dict[str, Any]]) -> Iterable[dict[str, Any]]:
        # Ownership and token membership are read from storage on every scoped
        # read. Keep local heartbeat precision without touching the fleet cache.
        return (merge_node_observation(self.sandboxes.get(record["id"]), record) for record in records)

    def _monitor_node_records(
        self, records: Iterable[dict[str, Any]], *, scoped: bool = False, include_subscription_usage: bool = False,
    ) -> list[dict[str, Any]]:
        visible = [record for record in records if record.get("status") != DAEMON_NODE_DELETED_STATUS]
        if scoped:
            node_ids = {record["id"] for record in visible}
            if not node_ids:
                return []
            active_runs_by_node = self._active_runs_by_node(node_ids=node_ids)
            queued_counts = self.daemon_store.queued_command_counts(node_ids=node_ids)
        else:
            active_runs_by_node = self._active_runs_by_node()
            queued_counts = self.daemon_store.queued_command_counts()
        release = client_version_key(self.bundled_client_version()) if visible and self.bundled_client_version else None
        nodes = []
        for sandbox in sorted(
            visible,
            key=lambda item: self._selection_key(
                item, active_runs_by_node.get(item["id"], [])
            ),
        ):
            liveness = self._liveness(sandbox)
            nodes.append(
                {
                    **public_sandbox_record(sandbox, include_subscription_usage=include_subscription_usage),
                    "queuedCommandCount": queued_counts.get(sandbox["id"], 0),
                    "activeRuns": [
                        daemon_active_run(run)
                        for run in active_runs_by_node.get(sandbox["id"], [])
                    ],
                    "online": liveness["online"],
                    "stale": liveness["stale"],
                    "dispatchable": liveness["dispatchable"],
                    "clientOutdated": client_outdated(sandbox),
                    "clientUpdateAvailable": client_update_available(sandbox, release),
                    **(
                        {"lastSeenAgeMs": liveness["lastSeenAgeMs"]}
                        if "lastSeenAgeMs" in liveness
                        else {}
                    ),
                    **(
                        {"lastPollAgeMs": liveness["lastPollAgeMs"]}
                        if "lastPollAgeMs" in liveness
                        else {}
                    ),
                }
            )
        return nodes

    def monitor_nodes_for_token(self, token: str | None) -> list[dict[str, Any]] | None:
        allowed = self._nodes_for_ui_token(token)
        return self._monitor_persisted_scope(allowed) if allowed else None

    def _nodes_for_ui_token(self, token: str | None) -> list[dict[str, Any]]:
        token_hash = hash_daemon_node_token(token)
        if not token_hash:
            return []
        return [record for record in self.daemon_store.list_nodes(ui_token_hash=token_hash)
                   if sandbox_ui_token_matches(record, token)]

    def control_panel_nodes(self) -> list[dict[str, Any]]:
        nodes = self.monitor_nodes()
        for node in nodes:
            # Fleet health does not grant access to private Thread contents.
            node["activeRuns"] = [
                {key: run[key] for key in ("commandId", "runId", "agent", "startedAt") if key in run}
                for run in node.get("activeRuns", [])
            ]
            plain = self.plain_node_tokens.get(node["id"])
            if plain and not (node.get("nodeLocation") == "user-device" and node.get("userId")):
                node["nodeToken"] = plain
        return nodes

    def count_user_device_nodes(self, user_id: str) -> int:
        """Live personal computers owned by a user.

        Deleted nodes are excluded: a tombstone is a computer the user no
        longer has, so it must not consume a slot in their limit.
        """
        self._refresh_persisted_liveness()
        return sum(
            1
            for sandbox in self.sandboxes.values()
            if sandbox.get("userId") == user_id
            and sandbox.get("status") != DAEMON_NODE_DELETED_STATUS
            and not sandbox.get("retiredAt")
            and infer_node_location(sandbox) == "user-device"
        )

    def find_by_user(
        self, user_id: str, workspace_path: str | None = None, *, workspace_id: str | None = None
    ) -> dict[str, Any] | None:
        self._refresh_persisted_liveness()
        matches = [
            sandbox
            for sandbox in self.sandboxes.values()
            if sandbox.get("userId") == user_id
            and sandbox.get("status") != DAEMON_NODE_DELETED_STATUS
            and (workspace_id is None or (
                sandbox.get("workspaceId") == workspace_id and not sandbox.get("managedNodeId")
            ))
            and (
                not workspace_path
                or not sandbox.get("workspacePath")
                or workspace_paths_match(sandbox.get("workspacePath"), workspace_path)
            )
        ]
        if not matches:
            return None
        active_runs_by_node = self._active_runs_by_node(node_ids={node["id"] for node in matches})
        return min(
            matches,
            key=lambda sandbox: self._selection_key(
                sandbox, active_runs_by_node.get(sandbox["id"], [])
            ),
        )

    def _active_runs_by_node(self, *, node_ids: set[str] | None = None) -> dict[str, list[dict[str, Any]]]:
        active_runs_by_node: dict[str, list[dict[str, Any]]] = defaultdict(list)
        runs = self.daemon_store.list_active_runs() if node_ids is None else self.daemon_store.list_active_runs(node_ids=node_ids)
        for run in runs:
            active_runs_by_node[run["nodeId"]].append(run)
        return active_runs_by_node

    def _selection_key(
        self, sandbox: dict[str, Any], active_runs: list[dict[str, Any]]
    ) -> tuple[int, int, float, str]:
        liveness = self._liveness(sandbox)
        timestamp = (
            sandbox.get("lastSeenAt")
            or sandbox.get("updatedAt")
            or sandbox.get("createdAt")
            or ""
        )
        try:
            seen_at = datetime.fromisoformat(
                timestamp.replace("Z", "+00:00")
            ).timestamp()
        except ValueError:
            seen_at = 0.0
        return (
            0
            if liveness["dispatchable"] and node_accepts_run(sandbox, active_runs=active_runs)
            else 1,
            0 if liveness["online"] else 1,
            -seen_at,
            sandbox["id"],
        )

    def is_live(self, sandbox_id: str) -> bool:
        self._refresh_persisted_liveness(sandbox_id)
        sandbox = self.sandboxes.get(sandbox_id)
        return bool(sandbox and self._liveness(sandbox)["online"])

    def assert_node_authenticated(self, sandbox_id: str, token: str | None) -> None:
        """Validate a runtime token without renewing liveness or changing node state."""
        self._hydrate_node(sandbox_id)
        with self.dispatch_scope([sandbox_id]):
            self._assert_authorized(sandbox_id, token)

    def assert_node_event_authorized(self, sandbox_id: str, token: str | None) -> None:
        """Authorize non-run events without attempting run-event bookkeeping."""
        self._hydrate_node(sandbox_id)
        with self.dispatch_scope([sandbox_id]):
            self._assert_authorized(sandbox_id, token)
            self._mark_seen(sandbox_id)

    def _age_ms(self, iso_timestamp: str) -> int:
        seen_ms = iso_epoch_ms(iso_timestamp)
        if seen_ms is None:
            logger.warning(
                "Failed to parse timestamp for age calculation",
                iso_timestamp=iso_timestamp,
            )
            return 0
        return max(0, int(time.time() * 1000 - seen_ms))

    def _hydrate_node(self, sandbox_id: str) -> None:
        """Load cross-replica state before entering an authenticated node scope."""
        with self.dispatch_scope([sandbox_id]):
            persisted = self.daemon_store.get_node(sandbox_id)
            if persisted:
                self.sandboxes[sandbox_id] = merge_node_observation(
                    self.sandboxes.get(sandbox_id), persisted
                )

    def _hydrate_node_observation(self, sandbox_id: str, *, for_poll: bool = False) -> dict[str, Any]:
        with self.dispatch_scope([sandbox_id]):
            observed = self.daemon_store.get_node_observation(sandbox_id, for_poll=for_poll)
            if observed is None:
                self.sandboxes.pop(sandbox_id, None)
                raise UnknownDaemonNodeError(f'Unknown sandbox {sandbox_id}.')
            current = self.sandboxes.get(sandbox_id, {})
            self.sandboxes[sandbox_id] = merge_observation_fields(current, observed)
            return observed

    def _assert_authorized(self, sandbox_id: str, token: str | None) -> None:
        sandbox = self.sandboxes.get(sandbox_id)
        if not sandbox:
            logger.warning(
                "Daemon node request for unknown sandbox", sandbox_id=sandbox_id
            )
            raise UnknownDaemonNodeError(f"Unknown sandbox {sandbox_id}.")
        if not daemon_node_token_matches(sandbox, token):
            logger.warning("Unauthorized daemon node request", sandbox_id=sandbox_id)
            raise PermissionError("Unauthorized daemon node request.")
        if sandbox.get("status") == DAEMON_NODE_DELETED_STATUS:
            raise DeletedDaemonNodeError(
                f"Daemon node {sandbox_id} was deleted in the Admin Console."
            )

    @staticmethod
    def _persist_due(stamps: dict[str, float], sandbox_id: str) -> bool:
        monotonic_now = time.monotonic()
        last = stamps.get(sandbox_id)
        if (
            last is not None
            and monotonic_now - last < config.DAEMON_NODE_SEEN_PERSIST_INTERVAL_SECONDS
        ):
            return False
        return True

    def _should_persist_seen(self, sandbox_id: str, *, polled: bool = False) -> bool:
        """Rate-limit durable heartbeat writes under the node dispatch scope.

        A poll observation keeps its own clock. The long poll renews leases
        (a plain observation) right before it takes commands (the poll
        observation), so on one shared clock the plain write always won and
        ``lastPollAt`` never reached the row — and another replica, which
        reads only the row, saw a listening node as not dispatchable.
        """
        due = self._persist_due(self._last_seen_persisted_at, sandbox_id)
        if polled and self._persist_due(self._last_poll_persisted_at, sandbox_id):
            due = True
        return due

    def _remember_persisted_observation(
        self, sandbox_id: str, persisted: dict[str, Any], *, polled: bool,
    ) -> None:
        # A poll-only UPDATE must not restart the seen clock. Reconstruct each
        # deadline from the timestamp actually stored, using database age when
        # available so backend wall-clock skew does not change the due time.
        observed_ms = iso_epoch_ms(persisted.get('_observedAt') or now_iso())
        monotonic_now = time.monotonic()
        clocks = [('lastSeenAt', self._last_seen_persisted_at)]
        if polled:
            clocks.append(('lastPollAt', self._last_poll_persisted_at))
        for field, stamps in clocks:
            durable_ms = iso_epoch_ms(persisted.get(field))
            if durable_ms is None or observed_ms is None:
                stamps.pop(sandbox_id, None)
            else:
                stamps[sandbox_id] = monotonic_now - max(0, observed_ms - durable_ms) / 1000

    def _mark_seen(
        self, sandbox_id: str, *, polled: bool | None = None,
        observation: dict[str, Any] | None = None,
    ) -> None:
        """Record an observation of the daemon.

        ``polled`` True is a command poll (the node is listening for work);
        False is a draining daemon saying it will not poll again; None is any
        other authenticated traffic, which proves liveness only.
        """
        with self.dispatch_scope([sandbox_id]):
            sandbox = self.sandboxes.get(sandbox_id)
            if not sandbox:
                return
            revived = (
                not sandbox.get("retiredAt")
                and not node_finished_draining(sandbox)
                and sandbox["status"] in ("stopped", "provisioning", "failed")
            )
            patch = {"status": "ready", "lastError": None} if revived else {}
            now = now_iso()
            poll_patch: dict[str, str] = {}
            if polled:
                poll_patch = {"lastPollAt": now}
            elif polled is False:
                poll_patch = {"lastPollAt": NODE_POLL_DRAINED_AT}
            updated = {
                **sandbox,
                **{k: v for k, v in patch.items() if v is not None},
                "updatedAt": now,
                "lastSeenAt": now,
                **poll_patch,
            }
            if "lastError" in patch and patch["lastError"] is None:
                updated.pop("lastError", None)
            self.sandboxes[sandbox_id] = updated
            # An idle long poll calls this several times per second per node.
            # The in-memory view above stays exact for this replica's liveness
            # checks; the durable write is throttled well inside the liveness
            # timeout so other replicas still see the node as online. A drain
            # is written at once: dispatch on every replica must stop now.
            if (
                revived
                or polled is False
                or self._should_persist_seen(sandbox_id, polled=bool(polled))
            ):
                if revived or polled is False:
                    persisted = self.daemon_store.mark_node_seen(sandbox_id, patch, polled=polled)
                else:
                    persisted = self.daemon_store.touch_node_observation(
                        observation if observation is not None else sandbox,
                        interval_seconds=config.DAEMON_NODE_SEEN_PERSIST_INTERVAL_SECONDS,
                        polled=polled,
                    )
                if persisted:
                    self.sandboxes[sandbox_id] = (
                        merge_node_observation(updated, persisted)
                        if revived or polled is False
                        else merge_observation_fields(updated, persisted)
                    )
                    self._remember_persisted_observation(sandbox_id, persisted, polled=bool(polled))
                else:
                    self.sandboxes.pop(sandbox_id, None)
            if revived:
                logger.info(
                    "Daemon node came online",
                    sandbox_id=sandbox_id,
                    previous_status=sandbox["status"],
                )

    @staticmethod
    def _persisted_node_status(sandbox: dict[str, Any], active_node_ids: set[str]) -> str:
        # A deletion tombstone stays deleted across backend restarts,
        # or the daemon on that machine resurrects the node.
        if sandbox.get("status") == DAEMON_NODE_DELETED_STATUS:
            return DAEMON_NODE_DELETED_STATUS
        if sandbox.get("retiredAt"):
            return "stopped"
        if sandbox["id"] in active_node_ids:
            return "running"
        if sandbox.get("status") == "provisioning":
            return "provisioning"
        return "stopped"

    def _load_persisted_state(self) -> None:
        nodes = self.daemon_store.list_nodes()
        if nodes:
            logger.info("Loaded persisted daemon nodes", count=len(nodes))
        active_runs = self.daemon_store.list_active_runs()
        active_node_ids = {run["nodeId"] for run in active_runs}
        for sandbox in nodes:
            node_location = infer_node_location(sandbox)
            waiting_status = self._persisted_node_status(sandbox, active_node_ids)
            self.sandboxes[sandbox["id"]] = {
                **sandbox,
                **({"nodeLocation": node_location} if node_location else {}),
                "status": waiting_status,
                # A successful authenticated command poll proves that the same
                # daemon identity is live again. Keep its last registered
                # capability state during backend recovery so liveness cannot
                # become ready while every Logical Agent stays unavailable
                # until the daemon's next periodic registration.
                "agents": (
                    {agent: "unknown" for agent in AGENT_NAMES}
                    if sandbox.get("retiredAt")
                    else {
                        agent: (sandbox.get("agents") or {}).get(agent, "unknown")
                        for agent in AGENT_NAMES
                    }
                ),
                "updatedAt": now_iso(),
                "lastError": sandbox.get("lastError")
                or "Waiting for daemon node registration.",
            }

    def _refresh_persisted_liveness(self, sandbox_id: str | None = None, *, force: bool = False) -> None:
        """Merge newer durable lease observations from another backend replica.

        The fleet-wide form (no id) is throttled to one store read per persist
        interval: another replica cannot have written anything newer than that
        in between, and every list route calls this, so an unthrottled read
        would scan ``daemon_nodes`` under the global lock on each request.
        """
        # The throttle is read before taking the global lock so a request that
        # has nothing to refresh never queues behind dispatch; the check is
        # repeated under the lock because two requests can pass it together.
        if sandbox_id is None and not force and not self._fleet_liveness_refresh_due():
            return
        with self.dispatch_lock:
            if sandbox_id is None:
                if not force and not self._fleet_liveness_refresh_due():
                    return
                self._last_fleet_liveness_refresh_at = time.monotonic()
            persisted_nodes = (
                [self.daemon_store.get_node(sandbox_id)]
                if sandbox_id
                else self.daemon_store.list_nodes()
            )
            for persisted in persisted_nodes:
                if not persisted:
                    continue
                current = self.sandboxes.get(persisted["id"])
                if not current:
                    node_location = infer_node_location(persisted)
                    self.sandboxes[persisted["id"]] = {
                        **persisted,
                        **({"nodeLocation": node_location} if node_location else {}),
                        "agents": {
                            agent: (persisted.get("agents") or {}).get(agent, "unknown")
                            for agent in AGENT_NAMES
                        },
                    }
                    continue
                self.sandboxes[persisted["id"]] = merge_node_observation(current, persisted)

    def _fleet_liveness_refresh_due(self) -> bool:
        return (
            time.monotonic() - self._last_fleet_liveness_refresh_at
            >= config.DAEMON_NODE_SEEN_PERSIST_INTERVAL_SECONDS
        )

    def _liveness(self, sandbox: dict[str, Any]) -> dict[str, Any]:
        if sandbox.get("status") == "stopped" or not sandbox.get("lastSeenAt"):
            return {"online": False, "stale": True, "dispatchable": False}
        seen_ms = iso_epoch_ms(sandbox["lastSeenAt"])
        if seen_ms is None:
            logger.warning(
                "Failed to parse lastSeenAt for sandbox liveness",
                sandbox_id=sandbox.get("id"),
                last_seen=sandbox.get("lastSeenAt"),
            )
            return {"online": False, "stale": True, "dispatchable": False}
        now_ms = time.time() * 1000
        age = max(0, int(now_ms - seen_ms))
        online = age <= self.liveness_timeout_ms
        if not online:
            logger.debug(
                "Daemon node stale", sandbox_id=sandbox["id"], last_seen_age_ms=age
            )
        # Alive is not the same as listening for work. A daemon that beats but
        # whose command poll is failing (or that said it is draining) must not
        # be handed a run it will never take. A node that has not polled yet
        # keeps the benefit of the doubt: its first poll follows registration
        # within a second.
        poll_ms = iso_epoch_ms(sandbox.get("lastPollAt"))
        poll_age = max(0, int(now_ms - poll_ms)) if poll_ms is not None else None
        dispatchable = online and (
            poll_age is None or poll_age <= self.poll_freshness_ms
        )
        return {
            "online": online,
            "stale": not online,
            "dispatchable": dispatchable,
            "lastSeenAgeMs": age,
            **({"lastPollAgeMs": poll_age} if poll_age is not None else {}),
        }

    def is_dispatchable(self, sandbox_id: str) -> bool:
        """Live and listening for commands: the admission rule for new work."""
        self._refresh_persisted_liveness(sandbox_id)
        sandbox = self.sandboxes.get(sandbox_id)
        return bool(sandbox and self._liveness(sandbox)["dispatchable"])

    @property
    def poll_freshness_ms(self) -> int:
        """How old a node's last command poll may be and still count as listening.

        One maximal long-poll hold plus the liveness window: a poll held the
        full wait and then delayed by whatever the heartbeat tolerates.
        """
        return int(config.COMMAND_POLL_MAX_WAIT_SECONDS * 1000) + self.liveness_timeout_ms
