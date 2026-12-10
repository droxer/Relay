"""Runtime statuses a daemon reports for each executor on a computer.

Mirrors `DaemonAgentHealthStatus` in relay-core: `ready`; `failed` (its
readiness check failed); `unavailable` (not installed); `unresponsive` (its
check hung). A node record reads `unknown` for
a runtime that never reported. A stopped computer is liveness, derived on
read, never a runtime status.
"""

from __future__ import annotations

AGENT_RUNTIME_STATUSES = frozenset({"ready", "failed", "unavailable", "unresponsive"})
RUNTIME_CHECK_FAILURES = frozenset({
    "subscription_unavailable",
    "usage_limit",
    "login_required",
    "authentication_failed",
    "access_denied",
    "rate_limited",
    "network_error",
    "provider_unavailable",
    "configuration_error",
})

_NOT_READY_REASONS = {
    "failed": "its readiness check failed",
    "unavailable": "it is not installed",
    "unresponsive": "it stopped responding",
}


def executor_not_ready_message(executor_kind: str, status: str | None, *, prefix: str = "") -> str:
    """Why `executor_kind` cannot take work on a node, by its reported status."""
    reason = _NOT_READY_REASONS.get(status or "")
    subject = f"{prefix}{executor_kind}"
    if reason is None:
        return f"{subject} is not ready on this runtime node."
    return f"{subject} is not ready on this runtime node: {reason}."
