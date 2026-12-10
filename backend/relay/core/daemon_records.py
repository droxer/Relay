"""Daemon run and node record vocabulary every layer reads: terminal statuses,
the run-state keys the registry stamps on a record, and node location."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


class ComputerRunCapacityError(ValueError):
    """Admission refused a run before it could reserve execution."""

    def __init__(self, message: str, *, thread_active: bool = False) -> None:
        super().__init__(message)
        self.thread_active = thread_active


class ThreadRunActiveError(ValueError):
    """A different run request already holds the Thread's execution."""

    def __init__(self, session_id: str) -> None:
        super().__init__(f"Session {session_id} already has an active daemon run.")


class ComputerNotDispatchableError(ValueError):
    """The Computer could not accept a run at admission."""

    def __init__(self, node_id: str, *, online: bool) -> None:
        self.code = "node_not_accepting_commands" if online else "node_offline"
        reason = "is online but not taking commands" if online else "daemon node heartbeat expired"
        super().__init__(f"Sandbox {node_id} {reason}.")


DAEMON_NODE_DELETED_STATUS = "deleted"
TERMINAL_DAEMON_STATUSES = frozenset({"completed", "failed", "cancelled"})
# These events describe records that expire. Other node events preserve
# incarnation history after the corresponding Computer row is removed.
PRUNABLE_DAEMON_EVENT_PREFIXES = ("daemon.command.", "daemon.workspace.", "daemon.run_request.")
# Older versions emitted this event per heartbeat. It carries no incarnation data.
PRUNABLE_DAEMON_EVENT_TYPES = frozenset({"daemon.node.seen"})
DISPATCH_CLAIM_ID_STATE_KEY = "_relay_dispatch_claim_id"
DISPATCH_CLAIM_EXPIRES_STATE_KEY = "_relay_dispatch_claim_expires_at"
TERMINAL_EVENT_STATE_KEY = "_relay_terminal_event"
TERMINAL_CLAIM_ID_STATE_KEY = "_relay_terminal_claim_id"


# Set when a restarted daemon reports it admitted this run and will not resume
# it. Kept apart from _relay_recovery_required, which marks a stuck save and
# makes finalization stand down; a late exit report must still finalize.
EXECUTION_INTERRUPTED_STATE_KEY = "_relay_execution_interrupted_at"


# Set when the daemon reports it cannot verify the process exited after a stop.
# The run stays reserved; a person may now report it gone.
EXIT_UNCONFIRMED_STATE_KEY = "_relay_exit_unconfirmed_at"

# A backend stop timed out without exit evidence. This opens human recovery;
# unlike a terminal event it never releases the delivered reservation.
RUNTIME_STARTED_COMMAND_STATE_KEY = "_relay_runtime_started_command"
STOP_ACK_LOST_STATE_KEY = "_relay_stop_ack_lost_at"
STOP_ACK_GRACE_SECONDS = 60

TERMINAL_CLAIM_EXPIRES_STATE_KEY = "_relay_terminal_claim_expires_at"


# What a draining daemon's `lastPollAt` becomes: a poll so old it can never
# count as fresh. Distinct from "never polled", which gets the benefit of the
# doubt, because the daemon told us it will not take work again.
NODE_POLL_DRAINED_AT = "1970-01-01T00:00:00.000Z"


def node_finished_draining(node: dict[str, Any]) -> bool:
    """An explicit stop notice fences the node until its next registration."""
    return node.get("status") == "stopped" and node.get("lastPollAt") == NODE_POLL_DRAINED_AT


def infer_node_location(node: dict[str, Any]) -> str | None:
    """Infer location only from explicit or managed control-plane state."""
    explicit = node.get("nodeLocation")
    if explicit:
        return str(explicit)
    if node.get("managedNodeId"):
        return "managed"
    return None


def assigned_node_location(node: dict[str, Any]) -> str:
    """Classify a node during an authorized control-plane assignment."""
    if node.get("nodeLocation"):
        return str(node["nodeLocation"])
    if node.get("managedNodeId"):
        return "managed"
    return "user-device"


def runtime_run_capacity(node: dict[str, Any], executor_kind: str) -> int:
    """An omitted runtime limit inherits the Computer limit (legacy daemons)."""
    total = node.get("maxConcurrentRuns")
    total = total if type(total) is int and total > 0 else 1
    raw = ((node.get("agentDetails") or {}).get(executor_kind) or {}).get("maxConcurrentRuns")
    return min(total, raw) if type(raw) is int and raw > 0 else total


def runtime_details_without_subscription_usage(details: Any) -> Any:
    if isinstance(details, dict) and "subscriptionUsage" in details:
        return {key: value for key, value in details.items() if key != "subscriptionUsage"} or None
    return details


def node_without_subscription_usage(node: dict[str, Any]) -> dict[str, Any]:
    details = node.get("agentDetails")
    if not isinstance(details, dict):
        return node
    return {**node, "agentDetails": {
        agent: visible for agent, detail in details.items()
        if (visible := runtime_details_without_subscription_usage(detail)) is not None
    }}


def assignment_executor_kind(assignment: Mapping[str, Any]) -> str | None:
    return assignment.get("executorKind") or assignment.get("agent")


def assignment_runtime(request: dict[str, Any]) -> str | None:
    assignments = request.get("assignments") or []
    index = request.get("currentIndex", 0)
    if not 0 <= index < len(assignments):
        return None
    return assignment_executor_kind(assignments[index])
