"""A computer reads as outdated when it lacks a capability the backend knows.

Pin the backend, protocol and registration lists together. A capability
that depends on the installed runtime is advertised only after its probe
and must stay out of the installer's unconditional capabilities.
"""

from __future__ import annotations

import re
from pathlib import Path

from relay.core.daemon_capabilities import DAEMON_NODE_CAPABILITIES, DAEMON_RECOGNIZED_CAPABILITIES, missing_capabilities

REPO = Path(__file__).parents[3]
PROTOCOL = (REPO / "packages/relay-core/src/daemon-node-protocol.ts").read_text()
DAEMON = (REPO / "packages/relay-daemon/src/index.ts").read_text()
ADVERTISED = (REPO / "packages/relay-daemon/src/capabilities.ts").read_text()


def _protocol_capabilities() -> set[str]:
    match = re.search(r"type DaemonNodeCapability\s*=([^;]+);", PROTOCOL)
    assert match, "DaemonNodeCapability not found"
    return set(re.findall(r'"([a-z0-9-]+)"', match.group(1)))


def _advertised_capabilities() -> set[str]:
    constants = dict(re.findall(
        r'export const (DAEMON_CAPABILITY_[A-Z_]+): DaemonNodeCapability = "([a-z0-9-]+)";', PROTOCOL,
    ))
    # The bundle manifest is built from the same list, so registration must send it whole.
    assert "capabilities: [...DAEMON_ADVERTISED_CAPABILITIES," in DAEMON
    match = re.search(r"DAEMON_ADVERTISED_CAPABILITIES[^=]*= \[([^\]]+)\]", ADVERTISED)
    assert match, "daemon advertised capabilities not found"
    advertised = set()
    for entry in (item.strip() for item in match.group(1).split(",")):
        if not entry:
            continue
        literal = re.fullmatch(r'"([a-z0-9-]+)"', entry)
        assert literal or entry in constants, f"unresolved capability {entry}"
        advertised.add(literal.group(1) if literal else constants[entry])
    return advertised


def test_the_backend_knows_exactly_the_protocol_capabilities() -> None:
    assert set(DAEMON_RECOGNIZED_CAPABILITIES) == _protocol_capabilities()


def test_a_current_daemon_advertises_every_unconditional_capability() -> None:
    conditional = {"codex-goal-v1", "claude-goal-v1", "antigravity-goal-v1", "opencode-goal-v1", "grok-goal-v1"}
    assert _advertised_capabilities() == set(DAEMON_RECOGNIZED_CAPABILITIES) - conditional
    probes = (REPO / "packages/relay-daemon/src/native-goals.ts").read_text()
    assert set(re.findall(r'"([a-z]+-goal-v1)"', probes)) == conditional
    assert "nativeGoalCapabilities[agent]" in DAEMON
    assert (conditional | {"goal-mode-v1"}).isdisjoint(DAEMON_NODE_CAPABILITIES)


def test_a_computer_can_keep_the_compatibility_listing_without_an_update() -> None:
    assert missing_capabilities({"lastSeenAt": "earlier", "capabilities": list(DAEMON_NODE_CAPABILITIES)}) == []


def test_a_current_daemon_advertises_durable_output_acknowledgement() -> None:
    assert "durable-output-ack" in _advertised_capabilities()
