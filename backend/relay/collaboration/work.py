"""Pure work acceptance, planning and repair policy; no daemon or agent I/O."""

from __future__ import annotations

from copy import deepcopy
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from ..core.role_charters import role_charter
from .contracts import text_list
from .delegation import DELEGATION_REFUSAL, delegation_request
from .styles import role_stage

MAX_WORK_ITEMS = 16
# One budget for every full-sequence rerun in a round: findings repairs here
# and the coordinator's runtime-failure repairs in policy.py both draw on it.
MAX_REPAIRS = 2
MAX_CONSULTATIONS = 2
MAX_QUESTION_LOG = 20

WORK_PROTOCOL = "_relay_work_protocol"
WORK_RESULTS = "_relay_work_results"
PENDING_REVIEWS = "_relay_pending_reviews"
WORK_REPAIRS = "_relay_work_repairs"
RUNTIME_REPAIRS = "_relay_repair_count"
WORK_REPAIR_NOTE = "_relay_work_repair_note"
WORK_REPAIR_TARGET = "_relay_work_repair_target"
PLAN_OMISSIONS = "_relay_plan_omissions"
WORK_PLAN_ERROR = "_relay_work_plan_error"
QUESTION_RESUME = "_relay_question_resume"
QUESTION_TARGET = "_relay_question_target"
QUESTION_NOTE = "_relay_question_note"
QUESTION_COUNT = "_relay_question_count"
QUESTION_ID = "_relay_question_id"
QUESTION_LOG = "_relay_question_log"
QUESTION_REFUSAL = "_relay_question_refusal"
WORK_STATE_KEYS = frozenset(
    {
        WORK_PROTOCOL,
        DELEGATION_REFUSAL,
        WORK_RESULTS,
        WORK_REPAIRS,
        PENDING_REVIEWS,
        WORK_REPAIR_NOTE,
        WORK_REPAIR_TARGET,
        WORK_PLAN_ERROR,
        PLAN_OMISSIONS,
        QUESTION_RESUME,
        QUESTION_TARGET,
        QUESTION_NOTE,
        QUESTION_COUNT,
        QUESTION_ID,
        QUESTION_LOG,
        QUESTION_REFUSAL,
    }
)


_MESSAGE_KINDS = frozenset({"question", "answer", "blocker", "handoff", "decision"})
_PLAN_ITEM_KEYS = frozenset({"agentId", "objective", "acceptanceCriteria", "expectedOutputs"})


def _valid_work_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip()) and len(value) <= 2000


def _valid_work_id(value: Any) -> bool:
    return isinstance(value, str) and bool(value) and len(value) <= 200


def _validate_findings(entries: Any) -> list[dict[str, Any]] | None:
    if not isinstance(entries, list) or len(entries) > 20:
        return None
    cleaned: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            return None
        target, text = entry.get("workItemId"), entry.get("note")
        if not _valid_work_id(target) or not _valid_work_text(text):
            return None
        cleaned.append({"workItemId": target, "note": text})
    return cleaned


def _validate_messages(entries: Any) -> list[dict[str, Any]] | None:
    if not isinstance(entries, list) or len(entries) > 20:
        return None
    cleaned: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            return None
        kind = entry.get("kind")
        target, text = entry.get("toWorkItemId"), entry.get("text")
        to_agent_id = entry.get("toAgentId")
        question_id = entry.get("questionId")
        in_reply_to = entry.get("inReplyTo")
        if kind not in _MESSAGE_KINDS or not _valid_work_text(text):
            return None
        for opt_id in (target, to_agent_id, question_id, in_reply_to):
            if opt_id is not None and not _valid_work_id(opt_id):
                return None
        cleaned.append(
            {
                "kind": kind,
                "text": text,
                **({"toWorkItemId": target} if target else {}),
                **({"toAgentId": to_agent_id} if to_agent_id else {}),
                **({"questionId": question_id} if question_id else {}),
                **({"inReplyTo": in_reply_to} if in_reply_to else {}),
            }
        )
    return cleaned


def _validate_plan(plan: Any) -> list[dict[str, Any]] | None:
    if not isinstance(plan, list) or len(plan) > MAX_WORK_ITEMS:
        return None
    for item in plan:
        if not isinstance(item, dict) or set(item) - _PLAN_ITEM_KEYS:
            return None
        agent_id = item.get("agentId")
        objective = item.get("objective")
        if not _valid_work_id(agent_id) or not isinstance(objective, str) or not 1 <= len(objective) <= 4000:
            return None
        text_list(item.get("acceptanceCriteria"), "acceptanceCriteria")
        text_list(item.get("expectedOutputs"), "expectedOutputs")
    return deepcopy(plan)


def validate_work_result(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict) or value.get("status") not in ("done", "continue", "blocked"):
        return None
    try:
        evidence = text_list(value.get("evidence", []), "evidence")
        note = value.get("note", "")
        if not isinstance(note, str) or len(note) > 2000:
            return None
        result: dict[str, Any] = {"status": value["status"], "evidence": evidence, "note": note.strip()}
        if "delegation" in value:
            if value["status"] != "continue" or "plan" in value:
                return None
            result["delegation"] = delegation_request(value["delegation"])
        findings = _validate_findings(value.get("findings", []))
        messages = _validate_messages(value.get("messages", []))
        if findings is None or messages is None:
            return None
        result["findings"] = findings
        result["messages"] = messages
        # Plan semantics are checked against the frozen, authorized roster.
        if "plan" in value:
            validated_plan = _validate_plan(value["plan"])
            if validated_plan is None:
                return None
            result["plan"] = validated_plan
        if result["status"] == "done" and result["findings"]:
            return None
        return result
    except (ValueError, TypeError):
        return None


def repairs_used(state: dict[str, Any]) -> int:
    return int(state.get(WORK_REPAIRS) or 0) + int(state.get(RUNTIME_REPAIRS) or 0)


def question_id_for(requester_id: str, count: int, target: str, text: str) -> str:
    """Stable identifier linking one consultation question and its answer."""
    return f"q_{uuid5(NAMESPACE_URL, f'{requester_id}:consult:{count}:{target}:{text}')}"


def consultation_prompt(requester: str, question_id: str, text: str) -> str:
    return (
        f"Answer the question from work item {requester} [questionId: {question_id}]: {text}\n"
        "Do not repeat implementation or modify files. "
        f'Include an answer message addressed to {requester} with inReplyTo "{question_id}" in work.messages.'
    )


def consultation_answer_matches(
    message: dict[str, Any], *, requester: str | None, open_question_id: str | None
) -> bool:
    if message.get("kind") != "answer":
        return False
    # One question is open, so an unaddressed answer can only be for its asker;
    # refusing it ended the whole round. An explicit recipient or inReplyTo must match.
    if requester and message.get("toWorkItemId") not in (requester, None, ""):
        return False
    reply_to = message.get("inReplyTo")
    if reply_to and open_question_id and reply_to != open_question_id:
        return False
    return True


def _correlate_answer(
    message: dict[str, Any], *, requester: str | None, open_question_id: str | None
) -> dict[str, Any]:
    return {
        **message,
        **({"toWorkItemId": requester} if requester and not message.get("toWorkItemId") else {}),
        **({"inReplyTo": open_question_id} if open_question_id and not message.get("inReplyTo") else {}),
    }


def record_question_entry(state: dict[str, Any], entry: dict[str, Any]) -> dict[str, Any]:
    """Append or replace a consultation record without mutating prior state."""
    qid = entry.get("questionId")
    existing = [deepcopy(item) for item in (state.get(QUESTION_LOG) or []) if isinstance(item, dict)]
    if qid and any(item.get("questionId") == qid for item in existing):
        updated = [deepcopy(entry) if item.get("questionId") == qid else item for item in existing]
    else:
        updated = [*existing, deepcopy(entry)][-MAX_QUESTION_LOG:]
    return {**state, QUESTION_LOG: updated}


def resolve_question_entry(
    state: dict[str, Any],
    question_id: str | None,
    *,
    status: str,
    reason: str | None = None,
    answer: str | None = None,
    answer_run_id: str | None = None,
    answered_by_agent_id: str | None = None,
) -> dict[str, Any]:
    if not question_id:
        return state
    existing = state.get(QUESTION_LOG) or []
    if not any(isinstance(item, dict) and item.get("questionId") == question_id for item in existing):
        return state
    updated = [
        {
            **deepcopy(item),
            "status": status,
            **({"reason": reason[:500]} if reason else {}),
            **({"answer": answer[:500]} if answer else {}),
            **({"answerRunId": answer_run_id} if answer_run_id else {}),
            **({"answeredByAgentId": answered_by_agent_id} if answered_by_agent_id else {}),
        }
        if isinstance(item, dict) and item.get("questionId") == question_id
        else deepcopy(item)
        for item in existing
    ]
    return {**state, QUESTION_LOG: updated}


def is_answer_turn(state: dict[str, Any], index: int) -> bool:
    """Whether this turn only answers a teammate's question."""
    return isinstance(state.get(QUESTION_RESUME), int) and state.get(QUESTION_TARGET) == index


def record_work_result(
    state: dict[str, Any],
    assignment: dict[str, Any],
    result: dict[str, Any] | None,
    *,
    completed: bool = False,
    answering: bool = False,
    requester: str | None = None,
    question_id: str | None = None,
) -> dict[str, Any]:
    """Record a turn's report. An answer turn keeps the contribution it answers
    for: acceptance stays with the original evidence, and only the answer
    messages are added."""
    results = dict(state.get(WORK_RESULTS) or {})
    key = assignment["assignmentId"]
    original = results.get(key)
    if answering and isinstance(original, dict) and original.get("status") != "missing":
        answers = [
            _correlate_answer(message, requester=requester, open_question_id=question_id)
            if consultation_answer_matches(message, requester=requester, open_question_id=question_id)
            else message
            for message in (result or {}).get("messages", [])
            if message.get("kind") == "answer"
        ]
        results[key] = {**original, "messages": [*original.get("messages", []), *answers]}
    elif answering and isinstance(result, dict):
        correlated = [
            _correlate_answer(message, requester=requester, open_question_id=question_id)
            if consultation_answer_matches(message, requester=requester, open_question_id=question_id)
            else message
            for message in result.get("messages", [])
        ]
        results[key] = {**result, "messages": correlated} if correlated else result
    else:
        # Distinguish successful execution without a claim from a step that
        # never ran. Keep this internal marker out of agent.completed.
        results[key] = result or {"status": "unverified" if completed else "missing", "evidence": []}
    return {**state, WORK_RESULTS: results}


def predecessor_context(
    state: dict[str, Any], dependencies: list[str]
) -> dict[str, Any]:
    """Bound prompt context while retaining every selected predecessor's status.

    The full attributed evidence remains in agent.completed events. These are
    excerpts, never an alternate source of acceptance truth.
    """
    context = {}
    for key in dependencies[: MAX_WORK_ITEMS + 2]:
        result = (state.get(WORK_RESULTS) or {}).get(key)
        if not isinstance(result, dict):
            continue
        evidence = result.get("evidence") or []
        excerpts = [item[:300] for item in evidence[:2]]
        entry: dict[str, Any] = {
            "status": result.get("status"),
            "note": (result.get("note") or "")[:300],
            "evidence": excerpts,
            "evidenceTruncated": excerpts != evidence,
        }
        findings = [
            item for item in result.get("findings") or []
            if isinstance(item, dict) and item.get("note")
        ]
        if findings:
            entry["findings"] = [
                {
                    **({"workItemId": item["workItemId"]} if item.get("workItemId") else {}),
                    "note": str(item["note"])[:200],
                }
                for item in findings[:2]
            ]
            if len(findings) > 2 or any(len(str(item["note"])) > 200 for item in findings[:2]):
                entry["findingsTruncated"] = True
        messages = [
            item for item in result.get("messages") or []
            if isinstance(item, dict) and item.get("text")
        ]
        decisions = [item["text"] for item in messages if item.get("kind") == "decision"]
        if decisions:
            entry["decisions"] = [text[:200] for text in decisions[:2]]
            if len(decisions) > 2 or any(len(text) > 200 for text in decisions[:2]):
                entry["decisionsTruncated"] = True
        open_messages = [item for item in messages if item.get("kind") in ("blocker", "question")]
        if open_messages:
            entry["openItems"] = [
                {"kind": item["kind"], "text": item["text"][:200]}
                for item in open_messages[:2]
            ]
            if len(open_messages) > 2 or any(len(item["text"]) > 200 for item in open_messages[:2]):
                entry["openItemsTruncated"] = True
        context[key] = entry
    return context


def required_work_has_evidence(assignments: list[dict[str, Any]], state: dict[str, Any]) -> bool:
    results = state.get(WORK_RESULTS) or {}
    return bool(state.get(WORK_PROTOCOL)) and all(
        results.get(item["assignmentId"], {}).get("evidence")
        for item in assignments if item.get("required", True)
    )


def completion_blockers(
    assignments: list[dict[str, Any]], state: dict[str, Any], *,
    allow_unfinished: bool = False,
) -> list[str]:
    required = {
        item["assignmentId"]: item for item in assignments if item.get("required", True)
    }
    blockers = [state[WORK_PLAN_ERROR]] if state.get(WORK_PLAN_ERROR) else []
    for failure in state.get("_relay_participant_failures") or []:
        if failure.get("assignmentId") in required:
            blockers.append("A required step failed to run.")
    if state.get(WORK_PROTOCOL):
        required_work = {
            item.get("workItemId") or key for key, item in required.items()
        }
        for report in (state.get(WORK_RESULTS) or {}).values():
            for finding in report.get("findings", []):
                if finding["workItemId"] in required_work:
                    blockers.append(f"A review found a problem that is still open: {finding['note']}")
        results = state.get(WORK_RESULTS) or {}
        # Invalidating stale results during repair must not erase an open defect.
        for reviewer, notes in state.get(PENDING_REVIEWS, {}).items():
            if results.get(reviewer, {}).get("status") != "done":
                blockers.extend(f"A review found a problem that is still open: {note}" for note in notes)
        for assignment_id in required:
            # A refused plan never dispatched the remaining steps. A turn
            # that succeeded without a claim has an explicit "unverified" result.
            if state.get(WORK_PLAN_ERROR) and assignment_id not in results:
                continue
            result = results.get(assignment_id) or {}
            # A valid unfinished report may request another bounded task round.
            # Findings, unexecuted steps and blocked work still fail closed.
            if (
                allow_unfinished
                and result.get("status") == "continue"
                and not result.get("findings")
            ):
                continue
            if result.get("status") not in ("done", "unverified"):
                blockers.append(unaccepted_work_reason(result))
    # The reasons name no step, so two steps stopping the same way read as one
    # sentence said twice; say it once.
    return list(dict.fromkeys(blockers))


# The preamble a gate stop puts before its reasons. The web strips it (the
# prompt's title already says the work stopped) — keep the two in step.
WORK_NEEDS_ATTENTION = "The work can't be accepted yet."


def unaccepted_work_reason(result: dict[str, Any]) -> str:
    """Why one required step cannot be accepted, in words a person can act on.

    These sentences are what the thread quotes to its human, so they name no
    internal ids: an assignment id means nothing to the reader."""
    status = result.get("status")
    note = result.get("note")
    if status in (None, "missing"):
        return "A required step ended without reporting what it did."
    if status == "blocked":
        return f"A required step is blocked: {note}" if note else "A required step is blocked."
    return f"A required step is not finished: {note}" if note else "A required step is not finished."


def repair_transition(
    assignments: list[dict[str, Any]],
    index: int,
    state: dict[str, Any],
    *,
    max_repairs: int,
) -> tuple[int, dict[str, Any]] | None:
    if repairs_used(state) >= max_repairs:
        return None
    current = assignments[index]
    result = (state.get(WORK_RESULTS) or {}).get(current["assignmentId"]) or {}
    if result.get("status") != "continue" or not result.get("findings"):
        return None
    targets = []
    for finding in result["findings"]:
        target = next(
            (
                position
                for position, item in enumerate(assignments[:index])
                if (item.get("workItemId") or item["assignmentId"])
                == finding["workItemId"]
                and item.get("workKind") in ("implementation", "repair")
                and item.get("mode", "action") == "action"
            ),
            None,
        )
        if target is None:
            return None
        targets.append(target)
    start = min(targets)
    # Sequential revalidation is conservative: every downstream result is stale.
    invalidated = {item["assignmentId"] for item in assignments[start:]}
    # A failed configured check is resolved by its next recorded pass.
    pending = dict(state.get(PENDING_REVIEWS, {}))
    notes = [finding["note"] for finding in result["findings"] if not finding.get("verificationFailure")]
    if notes:
        pending[current["assignmentId"]] = notes
    updated = {
        **state,
        PENDING_REVIEWS: pending,
        WORK_REPAIRS: int(state.get(WORK_REPAIRS) or 0) + 1,
        WORK_RESULTS: {
            key: value
            for key, value in (state.get(WORK_RESULTS) or {}).items()
            if key not in invalidated
        },
        WORK_REPAIR_TARGET: assignments[start]["assignmentId"],
        WORK_REPAIR_NOTE: "Repair these findings, then the affected contributions will be revalidated:\n"
        + "\n".join(
            f"{item['workItemId']}: {item['note']}" for item in result["findings"]
        ),
    }
    updated.pop("_relay_round_result", None)
    return start, updated


def work_repair_notes(
    assignments: list[dict[str, Any]], index: int, state: dict[str, Any]
) -> dict[str, str]:
    """The repair prompt notes for the member at ``index``, if any.

    The repaired item gets the findings; only work after it went stale, so only
    those members revalidate. An earlier member (a consultation target, the
    coordinator after a runtime repair) has nothing to revalidate.
    """
    note = state.get(WORK_REPAIR_NOTE)
    if not note:
        return {}
    repaired = next(
        (
            position
            for position, item in enumerate(assignments)
            if item["assignmentId"] == state.get(WORK_REPAIR_TARGET)
        ),
        None,
    )
    if repaired is None or index < repaired:
        return {}
    if assignments[index]["assignmentId"] in state.get(PENDING_REVIEWS, {}):
        note += "\nRecheck your findings. Set work.status to done if resolved, or return the remaining findings."
    if index == repaired:
        return {"repair_note": note}
    return {
        "work_revalidation_note": "Earlier evidence is stale; revalidate the updated work within your own role. "
        + note
    }


def question_transition(
    assignments: list[dict[str, Any]],
    index: int,
    state: dict[str, Any],
    reported: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any]] | None:
    """One bounded consultation at a time, with an explicit requester to resume.

    ``reported`` is this turn's own report. Pass it for an answer turn: the
    recorded result there is the earlier contribution, not the answer.
    """
    result = reported if reported is not None else (
        (state.get(WORK_RESULTS) or {}).get(assignments[index]["assignmentId"]) or {}
    )
    resume = state.get(QUESTION_RESUME)
    if isinstance(resume, int):
        requester = (
            assignments[resume].get("workItemId") or assignments[resume]["assignmentId"]
        )
        open_question_id = state.get(QUESTION_ID)
        matched_answer = next(
            (
                message
                for message in result.get("messages", [])
                if consultation_answer_matches(
                    message, requester=requester, open_question_id=open_question_id
                )
            ),
            None,
        )
        if (
            state.get(QUESTION_TARGET) != index
            or result.get("status") != "done"
            or matched_answer is None
        ):
            return None
        resumed = resolve_question_entry(
            state,
            open_question_id,
            status="answered",
            answer=matched_answer.get("text"),
            answered_by_agent_id=assignments[index].get("agentId"),
        )
        return resume, {
            key: value
            for key, value in resumed.items()
            if key not in (QUESTION_RESUME, QUESTION_TARGET, QUESTION_NOTE, QUESTION_ID)
        }
    if int(state.get(QUESTION_COUNT) or 0) >= MAX_CONSULTATIONS or result.get(
        "status"
    ) not in ("continue", "blocked"):
        return None
    for message in result.get("messages", []):
        if message.get("kind") != "question":
            continue
        target = _earlier_consultation_target(assignments, index, message)
        if target is not None:
            requester = (
                assignments[index].get("workItemId")
                or assignments[index]["assignmentId"]
            )
            target_item = assignments[target]
            target_work_item = target_item.get("workItemId") or target_item["assignmentId"]
            next_count = int(state.get(QUESTION_COUNT) or 0) + 1
            question_id = message.get("questionId") or question_id_for(
                requester, next_count, target_work_item, message["text"]
            )
            # The asker reruns once answered and reports afresh; an earlier
            # verdict left here would close the round on the old question.
            consult_state = {
                key: value for key, value in state.items() if key != "_relay_round_result"
            }
            consult_state = record_question_entry(
                consult_state,
                {
                    "questionId": question_id,
                    "fromWorkItemId": requester,
                    "fromAgentId": assignments[index].get("agentId"),
                    "toWorkItemId": target_work_item,
                    "toAgentId": target_item.get("agentId"),
                    "question": message["text"][:500],
                    "status": "open",
                },
            )
            return target, {
                **consult_state,
                QUESTION_RESUME: index,
                QUESTION_TARGET: target,
                QUESTION_COUNT: next_count,
                QUESTION_ID: question_id,
                QUESTION_NOTE: consultation_prompt(requester, question_id, message["text"]),
            }
    return None


def _earlier_consultation_target(
    assignments: list[dict[str, Any]], index: int, message: dict[str, Any]
) -> int | None:
    to_work_item = message.get("toWorkItemId")
    if to_work_item:
        return next(
            (
                position
                for position, item in enumerate(assignments[:index])
                if (item.get("workItemId") or item["assignmentId"]) == to_work_item
            ),
            None,
        )
    to_agent = message.get("toAgentId")
    if to_agent:
        return next(
            (
                position
                for position in range(index - 1, -1, -1)
                if assignments[position].get("agentId") == to_agent
            ),
            None,
        )
    return None


class IncompleteTeamPlan(ValueError):
    def __init__(self, missing: set[str]) -> None:
        super().__init__("The plan omitted a required team contribution.")
        self.missing = sorted(missing)


def compile_proposed_plan(
    assignments: list[dict[str, Any]], plan: Any, round_id: str
) -> list[dict[str, Any]]:
    if (
        not assignments
        or not assignments[0].get("coordinator")
        or not isinstance(plan, list)
        or not 0 <= len(plan) <= MAX_WORK_ITEMS
    ):
        raise ValueError(
            "A coordinator plan must contain at most 16 bounded work items."
        )
    templates = {
        item["agentId"]: item
        for item in assignments
        if not item.get("synthesizer") and not item.get("coordinator")
    }
    required = {key for key, item in templates.items() if item.get("required", True)}
    compiled = [deepcopy(assignments[0])]
    selected = set()
    for index, proposal in enumerate(plan):
        if not isinstance(proposal, dict) or set(proposal) - {
            "agentId",
            "objective",
            "acceptanceCriteria",
            "expectedOutputs",
        }:
            raise ValueError(
                "Plan items accept an owner, objective, acceptance criteria and expected outputs only."
            )
        agent_id = proposal.get("agentId")
        if not isinstance(agent_id, str) or agent_id not in templates:
            raise ValueError(
                "Plan owner must be an authorized specialist in this round."
            )
        objective = proposal.get("objective")
        if (
            not isinstance(objective, str)
            or not objective.strip()
            or len(objective) > 4000
        ):
            raise ValueError(
                "Every planned work item needs an objective of at most 4000 characters."
            )
        criteria = text_list(proposal.get("acceptanceCriteria"), "acceptanceCriteria")
        outputs = text_list(proposal.get("expectedOutputs"), "expectedOutputs")
        if not criteria or not outputs:
            raise ValueError(
                "Every planned item needs acceptance criteria and expected outputs."
            )
        template = templates[agent_id]
        item = {
            key: value
            for key, value in template.items()
            if key
            not in {
                "workItemId",
                "workOwnerAgentId",
                "workKind",
                "workObjective",
                "dependsOnWorkItemIds",
                "delegationAuthority",
            }
        }
        item.update(
            assignmentId=str(uuid5(NAMESPACE_URL, f"{round_id}:plan:{index}")),
            # The lead supplies the task boundary; the standing role charter
            # still governs how the specialist carries it out.
            brief=f"{objective.strip()}\n\n{role_charter(template.get('role'), template.get('roleLevel'))}",
            acceptanceCriteria=list(
                dict.fromkeys([*template.get("acceptanceCriteria", []), *criteria])
            ),
            expectedOutputs=outputs,
            required=True,
        )
        compiled.append(item)
        selected.add(agent_id)
    if required - selected:
        raise IncompleteTeamPlan(required - selected)
    # Preserve lifecycle order even when the lead lists release work before review.
    compiled[1:] = sorted(compiled[1:], key=lambda item: role_stage(item.get("role")))
    final = next(
        (deepcopy(item) for item in reversed(assignments) if item.get("synthesizer")),
        None,
    )
    if not final:
        raise ValueError("The plan needs an explicit result owner.")
    compiled.append(final)
    return compiled
