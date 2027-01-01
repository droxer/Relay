"""Project Bot execution policy shared by round progression and command delivery."""

from itertools import pairwise
from typing import Any

BOT_TASK_GUIDANCE = (
    "Coordinate execution through Tasks only. Check relay_list_tasks and relay_get_task first. "
    "Reuse its ID for progress, review and retries. Propose reassignment for owner approval. "
    "Create a Task only for new work. Use relay_start_task with its saved assignment. "
    "If tools are unavailable, report the blocker. Never delegate execution directly or do it yourself."
)

BOT_DELEGATION_GUIDANCE = (
    "For short, user-requested work in this Thread, you may use work.delegation with a listed Agent. "
    "Check its evidence and report the outcome or blockers. Do not edit files yourself. "
    "For existing or tracked work, check relay_list_tasks and relay_get_task and use relay_start_task. "
    "Never bypass Task prerequisites, verification or owner approval."
)


def bot_can_delegate(manifest: dict[str, Any]) -> bool:
    return bool(
        manifest.get("botDirectDelegation") is True
        and manifest.get("source") in ("message", "direct_delegation", "direct_consultation")
        and manifest.get("purpose") == "accomplish"
        and (manifest.get("workScope") or {}).get("kind") == "thread"
        and not (manifest.get("deliberation") or manifest.get("projectSetup") or manifest.get("teamSnapshot"))
    )


def bot_delegate_turn(assignment: dict[str, Any], manifest: dict[str, Any]) -> bool:
    receipt = manifest.get("delegation") or {}
    requester = assignment.get("delegatedByAgentId")
    return bool(
        bot_can_delegate(manifest) and manifest.get("source") == "direct_delegation"
        and requester and requester == (manifest.get("projectManager") or {}).get("agentId")
        and requester == receipt.get("requestedByAgentId")
        and assignment.get("agentId") == receipt.get("targetAgentId")
        and assignment.get("assignmentId") == receipt.get("childAssignmentId")
        and receipt.get("id") and assignment.get("delegationId") == receipt["id"]
    )


def is_bot_turn(assignment: dict[str, Any], manifest: dict[str, Any], *, requester_id: str | None = None) -> bool:
    """Pinned identity survives reassignment, retries and older manager snapshots."""
    agent_id = requester_id or assignment.get("agentId")
    return bool(agent_id and (
        agent_id == (manifest.get("projectManager") or {}).get("agentId")
        or agent_id == (manifest.get("projectSnapshot") or {}).get("botAgentId")
        or agent_id == (assignment.get("projectSnapshot") or {}).get("botAgentId")
    ))


def task_advice(assignment: dict[str, Any], manifest: dict[str, Any]) -> bool:
    """The Bot may answer a Task question but can never take its action turn."""
    return bool(manifest.get("source") == "direct_consultation"
                and (manifest.get("workScope") or {}).get("kind") == "task"
                and assignment.get("agentId") == (manifest.get("taskAdvisor") or {}).get("agentId")
                and is_bot_turn(assignment, manifest))


def task_advice_turns(manifest: dict[str, Any]) -> set[str]:
    """The yielded question and tool-free reply are intermediate turns, not deliverables."""
    bot = (manifest.get("taskAdvisor") or {}).get("agentId")
    if not bot or (manifest.get("workScope") or {}).get("kind") != "task":
        return set()
    items = manifest.get("assignments") or []
    excluded: set[str] = set()
    for requester, answer in pairwise(items):
        if answer.get("agentId") == bot and answer.get("mode") == "ask":
            excluded.update((requester["assignmentId"], answer["assignmentId"]))
    return excluded


def bot_consultation(assignment: dict[str, Any], manifest: dict[str, Any]) -> bool:
    requester = assignment.get("delegatedByAgentId")
    return bool(requester and assignment.get("consultation") is True
                and assignment.get("mode") == "ask" and assignment.get("phase") == "discussion"
                and (is_bot_turn(assignment, manifest, requester_id=requester) or task_advice(assignment, manifest)))


def consultation_result(assignment: dict[str, Any], reply: str | None) -> dict[str, Any] | None:
    """Only the conductor can attribute a tool-free reply to its pending question."""
    if not reply or not reply.strip() or len(reply) > 2000:
        return None
    return {"status": "done", "evidence": [reply], "messages": [{
        "kind": "answer", "text": reply, "inReplyTo": assignment["consultationQuestionId"],
        "toWorkItemId": assignment["consultationRequesterWorkItemId"],
    }]}
