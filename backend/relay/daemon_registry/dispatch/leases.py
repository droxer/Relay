"""Observe daemon heartbeats and renew leases held by the daemon."""

from __future__ import annotations

from typing import Any

from ...core.ids import now_iso
from .. import config
from ..state import RegistryState


HEARTBEAT_FEATURES = ("poll-liveness", "state", "durable-reports", "transport-status", "report-batches", "admission-retry", "report-receipt-release")
HEARTBEAT_STATES = ("ready", "draining", "stopped")


class CommandLeaseMixin(RegistryState):
    def heartbeat_settings(self) -> dict[str, Any]:
        """Return the server-owned lease policy advertised to every daemon.

        ``features`` tells a daemon what this backend's heartbeat understands:
        ``poll-liveness`` — an in-flight command poll already renews liveness
        and leases, so the daemon may skip beats while one is open;
        ``state`` — the body may carry ``state`` (``draining``/``stopped``).
        An older backend sends no list and the daemon keeps beating as before.
        """
        return {
            "intervalMs": max(
                1, self.liveness_timeout_ms // config.HEARTBEATS_PER_LIVENESS_WINDOW
            ),
            "timeoutMs": self.liveness_timeout_ms,
            "features": list(HEARTBEAT_FEATURES),
        }

    def heartbeat(
        self,
        sandbox_id: str,
        token: str | None,
        command_leases: list[tuple[str, str | None]] | None = None,
        *,
        lease_seconds: float = config.DAEMON_COMMAND_LEASE_SECONDS,
        state: str | None = None,
    ) -> dict[str, Any]:
        """Renew node liveness and any run leases through one explicit seam.

        Command polling and run events still count as observations for older
        daemons, but new daemons no longer depend on either traffic pattern to
        remain live. Both user-device and managed nodes use this contract;
        infrastructure recovery remains a managed-node policy concern.

        ``state`` ``draining`` marks the node as no longer taking work while it
        stays online for its running agents; ``stopped`` is the graceful exit.
        """
        if state is not None and state not in HEARTBEAT_STATES:
            raise ValueError(f"Unknown heartbeat state {state!r}.")
        observation = self._hydrate_node_observation(sandbox_id)
        with self.dispatch_scope([sandbox_id]):
            self._assert_authorized(sandbox_id, token)
            # A Computer registered on another replica needs its configuration
            # once. Routine probes keep using only the narrow projection.
            if 'agents' not in self.sandboxes[sandbox_id]:
                self._hydrate_node(sandbox_id)
                self._assert_authorized(sandbox_id, token)
            sandbox = self.sandboxes[sandbox_id]
            if sandbox.get("retiredAt"):
                raise PermissionError("Retired daemon node cannot renew its lease.")
            if state == "stopped":
                self.update_status(sandbox_id, {"status": "stopped", "lastError": None})
            else:
                self._mark_seen(
                    sandbox_id, polled=False if state == "draining" else None,
                    observation=observation,
                )
            self._assert_authorized(sandbox_id, token)
            if self.sandboxes[sandbox_id].get('retiredAt'):
                raise PermissionError('Retired daemon node cannot renew its lease.')
            records = None
            if command_leases:
                records = self._renew_command_leases(
                    sandbox_id,
                    command_leases,
                    lease_seconds=lease_seconds,
                )
            return {
                **self.command_lease_observations(sandbox_id, command_leases or [], records=records),
                **self.heartbeat_settings(),
            }

    def command_lease_observations(
        self, sandbox_id: str, command_leases: list[tuple[str, str | None]],
        *, records: dict[str, dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Read matching ownership evidence after an authenticated renewal/poll.

        `settledCommandIds` names submitted runs Relay already holds a terminal
        outcome for. A daemon still holding one has not reported it, so that
        outcome is a person's assertion; a daemon stuck verifying the exit may
        then let the run go.
        """
        accepted = []
        settled = []
        if records is None:
            records = self._command_lease_records(sandbox_id, command_leases)
        for command_id, lease_id in dict(command_leases).items():
            record = records.get(command_id)
            if not record:
                continue
            if record.get("status") in ("completed", "failed", "cancelled"):
                settled.append(command_id)
            elif (record.get("status") == "dispatched"
                  and record.get("leaseId") == lease_id and record.get("leaseExpiresAt")):
                accepted.append({"commandId": command_id, "leaseId": lease_id, "leaseExpiresAt": record["leaseExpiresAt"]})
        return {"commandLeases": accepted, "settledCommandIds": settled, "observedAt": now_iso()}

    def renew_active_command_leases(
        self,
        sandbox_id: str,
        token: str | None,
        command_leases: list[tuple[str, str | None]],
        *,
        lease_seconds: float = config.DAEMON_COMMAND_LEASE_SECONDS,
    ) -> None:
        with self.dispatch_scope([sandbox_id]):
            observation = self._hydrate_node_observation(sandbox_id)
            self._assert_authorized(sandbox_id, token)
            if "agents" not in self.sandboxes[sandbox_id]:
                self._hydrate_node(sandbox_id)
                self._assert_authorized(sandbox_id, token)
            self._mark_seen(sandbox_id, observation=observation)
            self._assert_authorized(sandbox_id, token)
            if command_leases:
                self._renew_command_leases(
                    sandbox_id, command_leases, lease_seconds=lease_seconds
                )

    def _renew_command_leases(
        self,
        sandbox_id: str,
        command_leases: list[tuple[str, str | None]],
        *,
        lease_seconds: float,
    ) -> dict[str, dict[str, Any]]:
        # The durable store, not this registry replica's memory, is the source
        # of truth for command ownership. A poll may land on a different
        # backend process from the one that dispatched the command.
        renewable = list(dict(command_leases).items())
        if renewable and hasattr(self.daemon_store, "renew_command_leases"):
            self.daemon_store.renew_command_leases(
                sandbox_id, renewable, lease_seconds=lease_seconds
            )
            # A held lease is the daemon saying the run is still under way.
            # Output is not: an agent can spend twenty minutes in a build or a
            # single slow tool call without printing a line, and judging it by
            # output alone reaps work that is plainly alive.
            records = self._command_lease_records(sandbox_id, renewable)
            for command_id, lease_id in renewable:
                record = records.get(command_id)
                if (record and record.get('status') == 'dispatched'
                        and (lease_id is None or record.get('leaseId') == lease_id)):
                    self._note_run_progress(record['runRequestId'], command_id)
            return records
        return {}

    def _command_lease_records(
        self, sandbox_id: str, command_leases: list[tuple[str, str | None]],
    ) -> dict[str, dict[str, Any]]:
        ids = list(dict(command_leases))
        records = {}
        for offset in range(0, len(ids), 50):
            records.update(self.daemon_store.command_lease_records(sandbox_id, set(ids[offset:offset + 50])))
        return records

    def _renew_known_active_command_leases(
        self, sandbox_id: str, *, lease_seconds: float
    ) -> None:
        if not hasattr(self.daemon_store, "renew_command_leases"):
            return
        active_leases = [
            (command["commandId"], None)
            for command in self.active_commands.values()
            if command.get("sandboxId") == sandbox_id
        ]
        if active_leases:
            self.daemon_store.renew_command_leases(
                sandbox_id, active_leases, lease_seconds=lease_seconds
            )
