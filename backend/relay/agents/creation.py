"""Validation for creating an agent. Shared by the user and admin routes."""

from __future__ import annotations

from typing import Any

from ..core.computer_identity import computer_id
from ..core.models import AGENT_ROLE_LEVELS, AGENT_ROLES
from ..core.node_readiness import is_live_node, ready_runtimes
from ..persistence.agent.placements import create_node_placement


class AgentCreationError(ValueError):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = status


def computer_nodes(
    ctx: Any, target_computer_id: str, user_id: str
) -> list[dict[str, Any]]:
    """All node records for this user's computer (online or not).

    The ``userId`` filter is what keeps one user from creating an
    agent on a computer that genuinely belongs to someone else — matching on
    computerId alone would not be enough, since a caller could still name
    another user's computerId directly in the request body.
    """
    return [
        node
        for node in ctx.registry.monitor_nodes()
        if computer_id(node) == target_computer_id
        and node.get("userId") == user_id
    ]


def create_agent_for_user(
    ctx: Any, supervisor_user_id: str, body: dict[str, Any]
) -> dict[str, Any]:
    nodes = validate_agent_setup(ctx, supervisor_user_id, body)
    agent = ctx.agent_store.create_agent(supervisor_user_id, agent_profile(body))
    _place_on_a_live_node(ctx, agent, nodes)
    return agent


def validate_agent_setup(ctx: Any, supervisor_user_id: str, body: dict[str, Any]) -> list[dict[str, Any]]:
    if any(not isinstance(body.get(key, ""), str) for key in ("computerId", "executorKind", "defaultRole")):
        raise AgentCreationError("agent_profile_invalid", "Invalid agent profile.")
    if "skillPolicy" in body:
        raise AgentCreationError(
            "skill_policy_grants_only",
            "Use skill grant routes to manage skillPolicy.",
            status=422,
        )
    target_computer_id = (body.get("computerId") or "").strip()
    if not target_computer_id:
        raise AgentCreationError("computer_required", "computerId is required.")
    nodes = computer_nodes(ctx, target_computer_id, supervisor_user_id)
    if not nodes:
        raise AgentCreationError(
            "computer_not_found", "Computer not found.", status=404
        )
    executor_kind = (body.get("executorKind") or "").strip()
    if executor_kind not in ready_runtimes(nodes):
        raise AgentCreationError(
            "runtime_unavailable",
            f"This computer does not have the {executor_kind or '(missing)'} runtime.",
        )
    default_role = (body.get("defaultRole") or "").strip()
    if default_role not in AGENT_ROLES:
        raise AgentCreationError(
            "role_invalid",
            f"defaultRole must be one of: {', '.join(AGENT_ROLES)}.",
        )
    raw_role_level = body.get("roleLevel")
    if raw_role_level is not None and raw_role_level != "":
        if not isinstance(raw_role_level, str) or raw_role_level.strip() not in AGENT_ROLE_LEVELS:
            raise AgentCreationError(
                "role_level_invalid",
                f"roleLevel must be one of: {', '.join(AGENT_ROLE_LEVELS)}.",
            )
    return nodes


def agent_profile(body: dict[str, Any]) -> dict[str, Any]:
    return {
        **{key: body[key] for key in ("displayName", "profileImageUrl", "instructions", "toolPolicy", "modelPolicy") if key in body},
        "computerId": body["computerId"].strip(),
        "executorKind": body["executorKind"].strip(),
        "defaultRole": body["defaultRole"].strip(),
        **({"roleLevel": body["roleLevel"].strip()} if body.get("roleLevel") else {}),
    }


def _place_on_a_live_node(
    ctx: Any, agent: dict[str, Any], nodes: list[dict[str, Any]]
) -> None:
    """Place the agent on a live node that can actually run its runtime, or leave it unplaced.

    A computer can be made up of several node records (re-provisioning swaps
    in a new node id, and the old record doesn't automatically go away), and
    those node records don't have to agree on which runtimes are ready.
    ready_runtimes() unions ready runtimes across all of a computer's nodes to
    decide whether creation is allowed, but placement has to land on the
    *specific* node that is actually ready for this executorKind — placing it
    on the wrong node would make the daemon's dispatch admission check reject
    this agent forever.

    An agent created while its computer is offline stays unplaced here;
    sync_node_agents places it when the computer next registers.
    """
    live = next(
        (
            node
            for node in nodes
            if is_live_node(node)
            and (node.get("agents") or {}).get(agent["executorKind"]) == "ready"
        ),
        None,
    )
    if live:
        create_node_placement(ctx.agent_placement_store, agent, live)
