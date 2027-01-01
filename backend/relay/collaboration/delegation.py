"""Pure, bounded compilation of an agent-requested A → B → A turn sequence."""

from copy import deepcopy
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from .conversation.bot_routing import BOT_TASK_GUIDANCE, bot_can_delegate, is_bot_turn
from .contracts import text_list

MAX_DELEGATIONS = 2
DELEGATION_REFUSAL = "_relay_delegation_refusal"


def delegation_request(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) - {
        "agentId", "objective", "context", "acceptanceCriteria", "expectedOutputs",
    }:
        raise ValueError("A delegation accepts a target, objective, context and deliverables only.")
    result: dict[str, Any] = {}
    for key, limit in (("agentId", 200), ("objective", 4000), ("context", 4000)):
        text = value.get(key, "")
        if not isinstance(text, str) or len(text) > limit or (key != "context" and not text.strip()):
            raise ValueError(f"Invalid delegation {key}.")
        if key != "context" or text.strip():
            result[key] = text.strip()
    for key in ("acceptanceCriteria", "expectedOutputs"):
        result[key] = text_list(value.get(key), key)
        if not result[key]:
            raise ValueError("Delegation needs acceptance criteria and expected outputs.")
    return result


def compile_delegation(
    assignments: list[dict[str, Any]], index: int, proposal: Any,
    candidates: list[dict[str, Any]], *, manifest: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    requester = assignments[index]
    if is_bot_turn(requester, manifest or {}) and not bot_can_delegate(manifest or {}):
        raise ValueError(BOT_TASK_GUIDANCE)
    request = delegation_request(proposal)
    count = sum(bool(item.get("delegatedByAgentId")) and not item.get("consultation") for item in assignments)
    if requester.get("delegatedByAgentId") or count >= MAX_DELEGATIONS:
        raise ValueError("Nested delegation is unavailable; at most two delegations are allowed per round.")
    if (
        requester.get("mode", "action") != "action"
        or requester.get("teamSnapshot")
        or (requester.get("projectSnapshot") or {}).get("collaborationStyle")
    ):
        raise ValueError("Direct delegation requires an individual action round.")
    target = next((item for item in candidates if item["agentId"] == request["agentId"]), None)
    if not target or target["agentId"] == requester["agentId"] or (
        target.get("daemonNodeId") != requester.get("daemonNodeId")
    ):
        raise ValueError("This agent is not an allowed, available delegation target.")
    identity = str(uuid5(NAMESPACE_URL, f"{requester['assignmentId']}:delegation"))
    child_id, resume_id = f"{identity}:work", f"{identity}:resume"
    brief = request["objective"] + (
        "\n\nContext: " + request["context"] if request.get("context") else ""
    ) + "\n\nReturn your changes, evidence and blockers to the requesting agent. Do not delegate further."
    if target.get("brief"):
        brief = f"{target['brief']}\n\n{brief}"
    child = {
        **deepcopy(target), "assignmentId": child_id, "brief": brief,
        "workObjective": brief, "required": False,
        "acceptanceCriteria": request["acceptanceCriteria"], "expectedOutputs": request["expectedOutputs"],
        "delegatedByAgentId": requester["agentId"], "delegationId": identity,
    }
    resume = {
        **deepcopy(requester), "assignmentId": resume_id,
        "brief": "Resume the original request. Inspect the delegate's result, handle any failure or blocker, "
        "and verify the deliverables before reporting your own outcome.\n\n" + (requester.get("brief") or ""),
        "delegationReturnId": identity,
    }
    resume.pop("workObjective", None)
    # A yielded rather than completing its task; only its resumed turn can certify it.
    yielded = {**deepcopy(requester), "required": False}
    planned = [*deepcopy(assignments[:index]), yielded, child, resume, *deepcopy(assignments[index + 1:])]
    receipt = {
        "id": identity, "requestedByAgentId": requester["agentId"], "targetAgentId": target["agentId"],
        "requesterAssignmentId": requester["assignmentId"], "childAssignmentId": child_id,
        "resumeAssignmentId": resume_id, **{key: value for key, value in request.items() if key != "agentId"},
    }
    return planned, receipt


def compile_consultation(
    assignments: list[dict[str, Any]],
    index: int,
    message: dict[str, Any],
    candidates: list[dict[str, Any]],
    *,
    question_id: str,
    question_count: int,
    max_consultations: int = 2,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Compile a bounded A -> B (answer only) -> A targeted consultation."""
    requester = assignments[index]
    target_agent_id = message.get("toAgentId")
    text = (message.get("text") or "").strip()
    if not isinstance(target_agent_id, str) or not target_agent_id or not text:
        raise ValueError("A targeted consultation requires a target agent and a question.")
    if requester.get("delegatedByAgentId") or question_count >= max_consultations:
        raise ValueError(
            f"Nested consultation is unavailable; at most {max_consultations} consultations are allowed per round."
        )
    if (
        requester.get("mode", "action") != "action"
        or requester.get("teamSnapshot")
        or (requester.get("projectSnapshot") or {}).get("collaborationStyle")
    ):
        raise ValueError("Targeted consultation requires an individual action round.")
    target = next((item for item in candidates if item["agentId"] == target_agent_id), None)
    if not target or target["agentId"] == requester["agentId"] or (
        target.get("daemonNodeId") != requester.get("daemonNodeId")
    ):
        raise ValueError("This agent is not an allowed, available consultation target.")
    requester_work_item = requester.get("workItemId") or requester["assignmentId"]
    identity = str(uuid5(NAMESPACE_URL, f"{requester['assignmentId']}:consultation:{question_id}"))
    child_id, resume_id = f"{identity}:answer", f"{identity}:resume"
    brief = (
        f"Answer the targeted consultation from {requester['agentId']} [questionId: {question_id}]. "
        "Do not modify workspace files, repeat implementation, or delegate/consult further. "
        f'Include an answer message addressed to {requester_work_item} with inReplyTo "{question_id}" in work.messages.'
    )
    if target.get("brief"):
        brief = f"{target['brief']}\n\n{brief}"
    child = {
        **deepcopy(target),
        "assignmentId": child_id,
        "mode": "ask",
        "phase": "discussion",
        "brief": brief,
        "workObjective": brief,
        "required": False,
        "acceptanceCriteria": [f"Provide an answer correlated to question {question_id} or report why it cannot be answered."],
        "expectedOutputs": [f"Typed answer message in work.messages referencing inReplyTo {question_id}."],
        "delegatedByAgentId": requester["agentId"],
        "consultation": True,
        "consultationId": identity,
        "consultationQuestionId": question_id,
        "consultationRequesterWorkItemId": requester_work_item,
        "consultationRequesterAgentId": requester["agentId"],
        "consultationQuestion": text[:500],
    }
    resume = {
        **deepcopy(requester),
        "assignmentId": resume_id,
        "brief": (
            f"Resume the original request after consultation [questionId: {question_id}]. "
            "Review the correlated answer (or refusal/failure note) and continue your work before reporting your outcome.\n\n"
            + (requester.get("brief") or "")
        ),
        "consultationReturnId": identity,
        "consultationQuestionId": question_id,
        "consultationReturnWorkItemId": requester_work_item,
    }
    resume.pop("workObjective", None)
    yielded = {**deepcopy(requester), "required": False}
    planned = [*deepcopy(assignments[:index]), yielded, child, resume, *deepcopy(assignments[index + 1:])]
    receipt = {
        "id": identity,
        "questionId": question_id,
        "requestedByAgentId": requester["agentId"],
        "targetAgentId": target["agentId"],
        "requesterAssignmentId": requester["assignmentId"],
        "requesterWorkItemId": requester_work_item,
        "childAssignmentId": child_id,
        "resumeAssignmentId": resume_id,
        "question": text[:500],
    }
    return planned, receipt
