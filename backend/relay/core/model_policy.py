"""An agent's model choice: which LLM its runtime CLI should run.

Model and reasoning effort are independent. Omitted fields use runtime defaults.
The id is passed verbatim to the runtime's model flag, so it is validated here
rather than trusted: catalogs differ per runtime and per provider, so the shape
is checked, not membership in a list.
"""

from __future__ import annotations

import re
from typing import Any

MODEL_ID_MAX_LENGTH = 128
UNSUPPORTED_REASONING_EFFORT = "This model does not support the agent's reasoning effort. Edit the agent profile."
# Covers bare ids (claude-opus-5-5, gpt-5.1-codex), provider-qualified ids
# (openai/gpt-5), tagged ids (qwen3:32b), and context suffixes ([1m]).
_MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@\[\]+-]*$")


REASONING_EFFORTS = {
    "codex": ("low", "medium", "high", "xhigh", "max", "ultra", "persistent"),
    "claude": ("low", "medium", "high", "xhigh", "max"),
    "pi": ("off", "minimal", "low", "medium", "high", "xhigh", "max"),
    "grok": ("minimal", "low", "medium", "high", "xhigh"),
    "opencode": ("low", "medium", "high"),
    "antigravity": ("none", "low", "medium", "high", "xhigh", "max"),
}


def normalize_model_policy(value: dict[str, Any], executor_kind: str = "") -> dict[str, Any]:
    unknown = set(value) - {"model", "reasoningEffort"}
    if unknown:
        raise ValueError(
            f"Unsupported modelPolicy field(s): {', '.join(sorted(unknown))}."
        )
    policy = {}
    if "reasoningEffort" in value:
        effort = value["reasoningEffort"]
        if effort not in REASONING_EFFORTS.get(executor_kind, ()):
            raise ValueError("Unsupported modelPolicy.reasoningEffort for this runtime.")
        policy["reasoningEffort"] = effort
    model = value.get("model")
    if model is None:
        return policy
    if not isinstance(model, str):
        raise ValueError("modelPolicy.model must be a string.")
    model = model.strip()
    if not model:
        return policy
    if len(model) > MODEL_ID_MAX_LENGTH:
        raise ValueError(
            f"modelPolicy.model must be at most {MODEL_ID_MAX_LENGTH} characters."
        )
    if not _MODEL_ID.match(model):
        raise ValueError(
            "modelPolicy.model may only contain letters, digits, and . _ : / @ [ ] + -"
        )
    return {**policy, "model": model}


def is_model_id(value: Any) -> bool:
    """Whether ``value`` is a model id the policy would accept as given."""
    return (
        isinstance(value, str)
        and 0 < len(value) <= MODEL_ID_MAX_LENGTH
        and _MODEL_ID.match(value) is not None
    )


def policy_model(agent: dict[str, Any]) -> str | None:
    """The model an agent pins, or None to use the runtime's default."""
    policy = agent.get("modelPolicy")
    model = policy.get("model") if isinstance(policy, dict) else None
    return model if isinstance(model, str) and model else None


def supports_assignment_effort(node: dict[str, Any], assignment: dict[str, Any]) -> bool:
    """The model catalog also signals runtime support on older Codex-only daemons."""
    effort = assignment.get("agentReasoningEffort")
    if not effort:
        return True
    kind = assignment["executorKind"]
    catalog = (node.get("agentDetails") or {}).get(kind, {}).get("reasoningEfforts", {})
    levels = catalog.get(assignment.get("agentModel") or "")
    if levels is None and kind == "codex":
        # Preserve existing pins during startup or when a custom endpoint has no catalog.
        return effort in REASONING_EFFORTS["codex"]
    return effort in REASONING_EFFORTS.get(kind, ()) and effort in (levels or [])


def assignment_model_policy(agent: dict[str, Any]) -> dict[str, str]:
    fields = {}
    if model := policy_model(agent):
        fields["agentModel"] = model
    if effort := (agent.get("modelPolicy") or {}).get("reasoningEffort"):
        fields["agentReasoningEffort"] = effort
    return fields
