from __future__ import annotations

from copy import deepcopy

from relay.collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
from relay.collaboration.policy import (
    REPORT_REMINDED_STATE_KEY,
    REPORT_REMINDER_TARGET_STATE_KEY,
    ROUND_RESULT_REJECTED_STATE_KEY,
    ROUND_RESULT_STATE_KEY,
    REPAIR_COUNT_STATE_KEY,
    REPAIR_NOTE_STATE_KEY,
    REPAIR_RESUME_INDEX_STATE_KEY,
    advance_after_success,
    assignment_reports_round_result,
    decide_failure,
    next_work_transition,
    result_requires_attention,
    validate_round_result,
)
from relay.collaboration.work import (
    QUESTION_NOTE,
    QUESTION_RESUME,
    QUESTION_TARGET,
    WORK_PLAN_ERROR,
    WORK_REPAIRS,
    WORK_RESULTS,
    record_work_result,
    repair_transition,
)


def _request(**overrides):
    return {
        "taskId": "task_1",
        "currentIndex": 1,
        "assignments": [
            {"assignmentId": "a1", "mode": "action", "coordinator": True},
            {"assignmentId": "a2", "mode": "action"},
        ],
        "state": {},
        **overrides,
    }


def test_only_direct_tasks_can_discard_a_rejected_result_without_a_wait():
    direct = _request(currentIndex=0, assignments=[{"assignmentId": "a1"}])
    assert not result_requires_attention(direct, "run_id_mismatch")
    assert result_requires_attention(direct, "truncated")
    for request in (
        _request(),
        {**direct, "taskId": None},
        {**direct, "state": {COLLABORATION_MANIFEST_STATE_KEY: {"teamSnapshot": {"id": "team"}}}},
        {**direct, "assignments": [{"workflowRunId": "workflow"}]},
        {**direct, "assignments": [{"awaitApproval": True}]},
    ):
        assert result_requires_attention(request, "run_id_mismatch")


def test_action_failure_requests_one_explicit_coordinator_repair() -> None:
    decision = decide_failure(
        _request(),
        {},
        outcome="Builder action failed.",
        agent_label="Builder",
        mode="action",
        max_runtime_repairs=1,
    )

    assert decision.kind == "repair"
    assert decision.next_index == 0
    assert decision.state[REPAIR_RESUME_INDEX_STATE_KEY] == 1
    assert "Builder" in decision.state[REPAIR_NOTE_STATE_KEY]


def test_taskless_failure_never_invents_coordinator_authority() -> None:
    decision = decide_failure(
        _request(taskId=None),
        {},
        outcome="Builder action failed.",
        agent_label="Builder",
        mode="action",
        max_runtime_repairs=1,
    )

    assert decision.kind == "fail"


def test_coordinator_repair_discards_stale_evidence_and_restarts_member_work():
    state = {
        WORK_RESULTS: {key: {"status": "done", "evidence": ["Old checks"]} for key in ("lead", "build", "verify")},
        "_relay_round_result": {"status": "done"},
        "_relay_participant_failures": [{"assignmentId": "verify"}],
        QUESTION_RESUME: 3, QUESTION_TARGET: 2, QUESTION_NOTE: "Old consultation",
    }
    before = deepcopy(state)
    request = _request(currentIndex=3, assignments=[
        {"assignmentId": "lead", "coordinator": True},
        {"assignmentId": "build"}, {"assignmentId": "verify"}, {"assignmentId": "review"},
    ])
    decision = decide_failure(request, state, outcome="Review failed", agent_label="Reviewer", mode="review", max_runtime_repairs=1)
    assert decision.kind == "repair"
    assert not decision.state.get(WORK_RESULTS)
    assert "_relay_round_result" not in decision.state
    assert not decision.state.get("_relay_participant_failures")
    assert not any(key in decision.state for key in (QUESTION_RESUME, QUESTION_TARGET, QUESTION_NOTE))
    next_index, _ = advance_after_success({**request, "currentIndex": 0}, decision.state)
    assert next_index == 1
    assert state == before


def test_discussion_failure_keeps_collecting_participants() -> None:
    request = _request(
        currentIndex=0,
        assignments=[
            {"assignmentId": "a1", "mode": "ask"},
            {"assignmentId": "a2", "mode": "ask"},
        ],
    )
    decision = decide_failure(
        request,
        {},
        outcome="Researcher ask failed.",
        agent_label="Researcher",
        mode="ask",
        max_runtime_repairs=1,
    )

    assert decision.kind == "continue"
    assert decision.next_index == 1
    assert decision.state["_relay_participant_failures"][0]["assignmentId"] == "a1"


def test_successful_repair_resumes_the_failed_assignment() -> None:
    next_index, state = advance_after_success(
        _request(currentIndex=0),
        {
            REPAIR_RESUME_INDEX_STATE_KEY: 1,
            REPAIR_NOTE_STATE_KEY: "repair it",
        },
    )

    assert next_index == 1
    assert REPAIR_RESUME_INDEX_STATE_KEY not in state
    assert REPAIR_NOTE_STATE_KEY not in state


def test_only_the_last_writable_assignment_reports_the_round_result() -> None:
    assignments = [
        {"mode": "action"},
        {"mode": "ask"},
        {"mode": "review"},
    ]

    assert assignment_reports_round_result(assignments, 0) is False
    assert assignment_reports_round_result(assignments, 1) is False
    assert assignment_reports_round_result(assignments, 2) is True


def test_explicit_review_synthesizer_owns_the_round_result() -> None:
    assignments = [
        {"assignmentId": "reviewer", "mode": "review"},
        {"assignmentId": "lead", "mode": "review", "synthesizer": True},
    ]

    assert assignment_reports_round_result(assignments, 0) is False
    assert assignment_reports_round_result(assignments, 1) is True


def test_round_result_adapter_rejects_unknown_status_and_caps_notes() -> None:
    assert validate_round_result({"roundResult": {"status": "maybe"}}) is None
    assert validate_round_result(
        {"roundResult": {"status": "continue", "note": " x "}}
    ) == {"status": "continue", "note": "x"}


def test_round_result_keeps_a_blocked_rounds_choices_only() -> None:
    offered = ["  Use   staging ", "Use prod", "Use prod", "", 3, *(f"o{n}" for n in range(9))]
    blocked = validate_round_result({"roundResult": {"status": "blocked", "options": offered}})
    assert blocked == {
        "status": "blocked",
        "options": ["Use staging", "Use prod", "o0", "o1", "o2", "o3"],
    }
    # Choices belong to a question; one option is no choice at all.
    assert "options" not in validate_round_result(
        {"roundResult": {"status": "done", "options": ["a", "b"]}}
    )
    assert "options" not in validate_round_result(
        {"roundResult": {"status": "blocked", "options": ["only"]}}
    )


def assignments():
    return [
        {"assignmentId": "lead", "agentId": "lead", "coordinator": True, "mode": "action"},
        {"assignmentId": "build", "agentId": "builder", "workKind": "implementation", "mode": "action"},
        {"assignmentId": "verify", "agentId": "reviewer", "workKind": "review", "mode": "review"},
        {"assignmentId": "final", "agentId": "lead", "synthesizer": True, "mode": "action"},
    ]


def result(status="done", **extra):
    return {"status": status, "evidence": ["pytest: 12 passed"], **extra}


def request(index, state=None):
    return {"assignments": assignments(), "currentIndex": index, "state": state or {}}


def answer(to="verify"):
    return result(
        evidence=["Answered the contract question"],
        messages=[{"kind": "answer", "toWorkItemId": to, "text": "Empty input is rejected."}],
    )


def test_answering_a_question_keeps_the_original_contribution_evidence():
    original = result(evidence=["Implemented POST /reset with tests"])
    waiting = {
        WORK_RESULTS: {"lead": result(), "build": original},
        QUESTION_RESUME: 2,
        QUESTION_TARGET: 1,
    }

    recorded = record_work_result(waiting, assignments()[1], answer(), answering=True)

    kept = recorded[WORK_RESULTS]["build"]
    assert kept["evidence"] == ["Implemented POST /reset with tests"]
    assert kept["messages"][-1]["kind"] == "answer"
    assert waiting[WORK_RESULTS]["build"] == original


def test_answer_turn_resumes_the_requester_and_keeps_original_evidence():
    original = result(evidence=["Implemented POST /reset with tests"])
    prior = {
        WORK_RESULTS: {"lead": result(), "build": original},
        QUESTION_RESUME: 2,
        QUESTION_TARGET: 1,
    }
    state = record_work_result(prior, assignments()[1], answer(), answering=True)

    transition = next_work_transition(
        request(1, prior), assignments()[1], answer(), state, max_repairs=2
    )

    assert transition.next_index == 2
    assert QUESTION_RESUME not in transition.state
    assert transition.state[WORK_RESULTS]["build"]["evidence"] == [
        "Implemented POST /reset with tests"
    ]


def test_a_blocked_answer_does_not_resume_the_requester():
    prior = {
        WORK_RESULTS: {"lead": result(), "build": result()},
        QUESTION_RESUME: 2,
        QUESTION_TARGET: 1,
    }
    blocked = {**answer(), "status": "blocked", "evidence": []}
    state = record_work_result(prior, assignments()[1], blocked, answering=True)

    transition = next_work_transition(
        request(1, prior), assignments()[1], blocked, state, max_repairs=2
    )

    assert transition.next_index is None
    assert transition.state[WORK_PLAN_ERROR]


def test_success_without_report_advances_without_repeating_the_step():
    state = {ROUND_RESULT_STATE_KEY: {"status": "done"}}
    transition = next_work_transition(request(1), assignments()[1], None, state)
    assert transition.next_index == 2
    assert transition.state[ROUND_RESULT_STATE_KEY] == {"status": "done"}
    assert REPORT_REMINDER_TARGET_STATE_KEY not in transition.state


def test_a_human_blocker_is_not_automatically_followed_up():
    verdict = {"status": "blocked", "note": "Which account should I use?"}
    state = {ROUND_RESULT_STATE_KEY: verdict}

    transition = next_work_transition(
        request(1), assignments()[1], None, state, max_repairs=2
    )

    assert transition.next_index is None
    assert transition.state[ROUND_RESULT_STATE_KEY] == verdict
    assert REPORT_REMINDER_TARGET_STATE_KEY not in transition.state


def test_old_reminder_finishes_without_replaying_again():
    reminded = {REPORT_REMINDER_TARGET_STATE_KEY: "build"}
    transition = next_work_transition(request(1, reminded), assignments()[1], None, reminded)
    assert transition.next_index == 2
    assert REPORT_REMINDER_TARGET_STATE_KEY not in transition.state


def test_a_filed_report_clears_the_reminder_target():
    reminded = {
        REPORT_REMINDED_STATE_KEY: ["build"],
        REPORT_REMINDER_TARGET_STATE_KEY: "build",
    }

    transition = next_work_transition(
        request(1, reminded), assignments()[1], result(), dict(reminded), max_repairs=2
    )

    assert transition.next_index == 2
    assert REPORT_REMINDER_TARGET_STATE_KEY not in transition.state


def test_a_rejected_verdict_is_not_reminded():
    rejected = {ROUND_RESULT_REJECTED_STATE_KEY: "malformed"}

    transition = next_work_transition(
        request(1), assignments()[1], None, rejected, max_repairs=2
    )

    assert transition.next_index is None


def test_an_optional_step_is_not_reminded():
    items = assignments()
    items[1]["required"] = False
    run_request = {**request(1), "assignments": items}

    transition = next_work_transition(run_request, items[1], None, {}, max_repairs=2)

    assert transition.next_index == 2
    assert REPORT_REMINDER_TARGET_STATE_KEY not in transition.state


def test_missing_report_in_a_styled_round_lets_the_next_member_inspect():
    items = assignments()
    for item in items:
        item["teamSnapshot"] = {"collaborationStyle": "lead_led"}
    reminded = {REPORT_REMINDED_STATE_KEY: ["build"]}
    run_request = {**request(1, reminded), "assignments": items}

    transition = next_work_transition(run_request, items[1], None, dict(reminded), max_repairs=2)

    assert transition.next_index == 2


def test_coordinator_plan_is_handed_back_for_compilation():
    plan = [{"agentId": "builder", "objective": "Build"}]
    state = {COLLABORATION_MANIFEST_STATE_KEY: {"roundId": "round_1"}}

    transition = next_work_transition(
        request(0), assignments()[0], result(plan=plan), state, max_repairs=2
    )

    assert transition.plan == plan
    assert transition.next_index == 1


def test_coordinator_without_a_plan_fails_closed():
    state = {COLLABORATION_MANIFEST_STATE_KEY: {"roundId": "round_1"}}

    transition = next_work_transition(
        request(0), assignments()[0], result(), state, max_repairs=2
    )

    assert transition.plan is None
    assert transition.next_index is None
    assert "work plan" in transition.state[WORK_PLAN_ERROR]


def test_coordinator_repair_turn_does_not_need_a_new_plan():
    prior = {REPAIR_NOTE_STATE_KEY: "Fix the runtime", "_relay_repair_resume_index": 1}
    state = {**prior, COLLABORATION_MANIFEST_STATE_KEY: {"roundId": "round_1"}}

    transition = next_work_transition(
        request(0, prior), assignments()[0], result(), state, max_repairs=2
    )

    assert transition.next_index == 1
    assert WORK_PLAN_ERROR not in transition.state


def test_review_findings_send_work_back_to_its_owner():
    state = record_work_result(
        {WORK_RESULTS: {"lead": result(), "build": result()}},
        assignments()[2],
        result("continue", findings=[{"workItemId": "build", "note": "Crashes"}]),
    )
    finding = state[WORK_RESULTS]["verify"]

    transition = next_work_transition(
        request(2), assignments()[2], finding, state, max_repairs=2
    )

    assert transition.next_index == 1
    assert transition.state[WORK_REPAIRS] == 1


def test_runtime_and_findings_repairs_share_one_budget():
    findings = record_work_result(
        {REPAIR_COUNT_STATE_KEY: 1, WORK_REPAIRS: 1},
        assignments()[2],
        result("continue", findings=[{"workItemId": "build", "note": "Crashes"}]),
    )
    assert repair_transition(assignments(), 2, findings, max_repairs=2) is None

    run_request = {**request(2), "taskId": "task_1"}
    decision = decide_failure(
        run_request,
        {WORK_REPAIRS: 2},
        outcome="Reviewer failed.",
        agent_label="Reviewer",
        mode="action",
        max_runtime_repairs=1,
    )
    assert decision.kind == "fail"


def test_an_unaddressed_answer_still_resumes_the_requester():
    prior = {
        WORK_RESULTS: {"lead": result(), "build": result()},
        QUESTION_RESUME: 2,
        QUESTION_TARGET: 1,
    }
    unaddressed = answer(to=None)
    state = record_work_result(prior, assignments()[1], unaddressed, answering=True)

    transition = next_work_transition(
        request(1, prior), assignments()[1], unaddressed, state, max_repairs=2
    )

    assert transition.next_index == 2
    assert WORK_PLAN_ERROR not in transition.state


def test_an_answer_addressed_to_someone_else_does_not_resume_the_requester():
    prior = {
        WORK_RESULTS: {"lead": result(), "build": result()},
        QUESTION_RESUME: 2,
        QUESTION_TARGET: 1,
    }
    misaddressed = answer(to="final")
    state = record_work_result(prior, assignments()[1], misaddressed, answering=True)

    transition = next_work_transition(
        request(1, prior), assignments()[1], misaddressed, state, max_repairs=2
    )

    assert transition.next_index is None


def test_a_consultation_drops_the_askers_earlier_round_verdict():
    """The asker reruns once answered; a stale verdict would close the round
    on the old question and ignore the answer."""
    asking = result(
        "continue",
        messages=[{"kind": "question", "toWorkItemId": "build", "text": "Reject empty input?"}],
    )
    prior = {"_relay_round_result": {"status": "blocked", "note": "old question"}}
    state = record_work_result(
        {**prior, WORK_RESULTS: {"lead": result(), "build": result()}}, assignments()[3], asking
    )

    transition = next_work_transition(
        request(3, prior), assignments()[3], asking, state, max_repairs=2
    )

    assert transition.next_index == 1
    assert transition.state[QUESTION_RESUME] == 3
    assert "_relay_round_result" not in transition.state


def test_a_solo_coordinator_plan_does_not_queue_itself_again():
    solo = [{**assignments()[0], "synthesizer": True}]
    state = {COLLABORATION_MANIFEST_STATE_KEY: {"roundId": "round_1"}}

    transition = next_work_transition(
        {"assignments": solo, "currentIndex": 0, "state": {}},
        solo[0],
        result(plan=[{"agentId": "lead", "objective": "Do it again"}]),
        state,
        max_repairs=2,
    )

    assert transition.plan is None
    assert transition.next_index == 1


def test_repair_notes_reach_only_the_repaired_item_and_the_work_after_it():
    from relay.collaboration.work import WORK_REPAIR_NOTE, WORK_REPAIR_TARGET, work_repair_notes

    state = {WORK_REPAIR_NOTE: "Repair: handle empty input", WORK_REPAIR_TARGET: "build"}
    items = assignments()

    assert work_repair_notes(items, 0, state) == {}
    assert work_repair_notes(items, 1, state) == {"repair_note": "Repair: handle empty input"}
    assert "revalidate" in work_repair_notes(items, 2, state)["work_revalidation_note"]
    assert work_repair_notes(items, 1, {}) == {}


def test_member_stop_survives_missing_work_and_invalid_optional_evidence():
    from relay.collaboration.work import WORK_PROTOCOL
    from relay.daemon_registry.runs.finalization import decide_completed_turn

    request = _request(currentIndex=0, state={WORK_PROTOCOL: True})
    for status, extra in [("blocked", {}), ("blocked", {"work": {"status": "blocked", "evidence": None}}),
                          ("continue", {})]:
        event = {"exitCode": 0, "roundResult": {"status": status, "note": "Which account?", **extra}}
        verdict = validate_round_result(event)
        for owner in (False, True):
            decision = decide_completed_turn(
                request, event, reports_round_result=owner, reported_round_result=verdict,
            )
            assert decision.round_result == verdict
            assert decision.rejected_reason is None
            transition = next_work_transition(
                request, request["assignments"][0], decision.work_result, {ROUND_RESULT_STATE_KEY: verdict},
            )
            assert transition.next_index is None
            if status == "blocked":
                delegate = {**request["assignments"][0], "delegatedByAgentId": "lead"}
                stopped = next_work_transition(
                    request, delegate, {"status": "blocked"}, {ROUND_RESULT_STATE_KEY: verdict},
                )
                assert stopped.next_index is None
                assert stopped.state[ROUND_RESULT_STATE_KEY] == verdict


def test_pending_output_keeps_the_team_handoff_guard():
    from relay.daemon_registry.runs.finalization import decide_completed_turn

    decision = decide_completed_turn(
        _request(), {"exitCode": 0, "outputTruncated": True},
        reports_round_result=True, reported_round_result=None,
    )
    assert decision.rejected_reason == "truncated"
    assert result_requires_attention(_request(), decision.rejected_reason)
