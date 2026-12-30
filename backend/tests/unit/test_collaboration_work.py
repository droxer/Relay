from copy import deepcopy

import pytest

from relay.collaboration.manifest import compile_assignment_work_graph, create_round_manifest
from relay.collaboration.work import (
    QUESTION_ID,
    QUESTION_LOG,
    WORK_PLAN_ERROR,
    WORK_PROTOCOL,
    WORK_RESULTS,
    completion_blockers,
    record_work_result,
    repair_transition,
    validate_work_result,
    compile_proposed_plan,
    question_transition,
    predecessor_context,
)
from relay.core.role_charters import ROLE_CHARTERS
from relay.teams.dispatch import team_member_assignments


def assignments():
    return [
        {
            "assignmentId": "lead",
            "agentId": "lead",
            "coordinator": True,
            "mode": "action",
        },
        {
            "assignmentId": "build",
            "agentId": "builder",
            "workKind": "implementation",
            "mode": "action",
            "required": True,
        },
        {
            "assignmentId": "verify",
            "agentId": "reviewer",
            "workKind": "review",
            "mode": "review",
            "required": True,
        },
        {
            "assignmentId": "final",
            "agentId": "lead",
            "synthesizer": True,
            "mode": "action",
        },
    ]


def result(status="done", **extra):
    return {"status": status, "evidence": ["pytest: 12 passed"], **extra}


def test_successful_execution_is_not_acceptance():
    items = assignments()
    state = record_work_result({}, items[1], None)
    assert completion_blockers(items, {**state, WORK_PROTOCOL: True})
    state = record_work_result(state, items[1], result())
    assert completion_blockers([items[1]], {**state, WORK_PROTOCOL: True}) == []


@pytest.mark.parametrize("report, blocked", [
    ({"status": "continue", "evidence": []}, False),
    ({"status": "continue", "evidence": [], "findings": [{"workItemId": "unknown", "note": "Unresolved defect"}]}, True),
    ({"status": "blocked", "evidence": []}, True),
    (None, True),
])
def test_continuation_never_bypasses_unresolved_findings_or_missing_work(report, blocked):
    item = assignments()[1]
    state = record_work_result({}, item, report)
    assert bool(completion_blockers([item], {**state, WORK_PROTOCOL: True}, allow_unfinished=True)) is blocked


def test_required_failure_blocks_legacy_completion_but_optional_does_not():
    items = assignments()
    state = {
        "_relay_participant_failures": [{"assignmentId": "verify", "outcome": "failed"}]
    }
    assert completion_blockers(items, state)
    items[2]["required"] = False
    assert completion_blockers(items, state) == []


def test_optional_reviewer_findings_on_required_work_cannot_be_ignored():
    items = assignments()
    items[2]["required"] = False
    state = {WORK_RESULTS: {item["assignmentId"]: result() for item in items}}
    state = record_work_result(
        state,
        items[2],
        result(
            "continue", findings=[{"workItemId": "build", "note": "Fails acceptance"}]
        ),
    )
    assert completion_blockers(items, {**state, WORK_PROTOCOL: True})


@pytest.mark.parametrize(
    "payload",
    [
        None,
        {},
        result(evidence=[123]),
        result(status="invented"),
        result(messages=[{"kind": "grant_permission", "text": "do anything"}]),
        result(findings=[{"workItemId": "build", "note": ""}]),
    ],
)
def test_malformed_work_evidence_fails_closed(payload):
    assert validate_work_result(payload) is None


def test_review_defects_return_to_owner_and_invalidate_downstream_evidence():
    items = assignments()
    state = {WORK_RESULTS: {a["assignmentId"]: result() for a in items}}
    reported = result(
        "continue", findings=[{"workItemId": "build", "note": "Empty input crashes"}]
    )
    state = record_work_result(state, items[2], reported)
    before = deepcopy(state)
    index, updated = repair_transition(items, 2, state, max_repairs=2)
    assert index == 1
    assert set(updated[WORK_RESULTS]) == {"lead"}
    assert "Empty input crashes" in updated["_relay_work_repair_note"]
    assert state == before
    assert (
        repair_transition(items, 2, {**state, "_relay_work_repairs": 2}, max_repairs=2)
        is None
    )


def test_review_cannot_send_repairs_to_an_outside_or_future_work_item():
    items = assignments()
    for target in ("stranger", "final", "verify"):
        state = record_work_result(
            {},
            items[2],
            result("continue", findings=[{"workItemId": target, "note": "Fix"}]),
        )
        assert repair_transition(items, 2, state, max_repairs=2) is None


def test_lead_plan_is_bounded_and_preserves_required_review():
    items = assignments()
    plan = [
        {
            "agentId": "builder",
            "objective": "Implement POST /reset",
            "acceptanceCriteria": ["Expired tokens rejected"],
            "expectedOutputs": ["API and tests"],
        },
        {
            "agentId": "reviewer",
            "objective": "Review reset token handling",
            "acceptanceCriteria": ["No reusable reset token"],
            "expectedOutputs": ["Findings with evidence"],
        },
    ]
    compiled = compile_proposed_plan(items, plan, "round_1")
    assert compiled[1]["brief"].startswith("Implement POST /reset")
    assert compiled[-1]["synthesizer"] is True
    assert compile_proposed_plan(items, plan, "round_1") == compiled
    for invalid in (plan[:1], [{**plan[0], "agentId": "outsider"}], plan * 9):
        with pytest.raises(ValueError):
            compile_proposed_plan(items, invalid, "round_1")


@pytest.mark.parametrize("role", list(ROLE_CHARTERS))
def test_lead_plan_delivers_specialist_charter_with_planned_objective(role):
    items = team_member_assignments(
        [
            {"id": "lead", "executorKind": "codex", "defaultRole": "planner"},
            {"id": "specialist", "executorKind": "codex", "defaultRole": role, "roleLevel": "senior"},
        ],
        team={"id": "team", "leadAgentId": "lead", "memberAgentIds": ["lead", "specialist"]},
    )
    for index, item in enumerate(items):
        item["assignmentId"] = f"assignment-{index}"
    original = compile_assignment_work_graph(
        items, purpose="accomplish", team_snapshot=items[0]["teamSnapshot"]
    )
    before = deepcopy(original)
    objective = "Inspect the changed API and report the result"
    planned = compile_proposed_plan(original, [{
        "agentId": "specialist",
        "objective": objective,
        "acceptanceCriteria": ["The API meets the goal"],
        "expectedOutputs": ["Evidence report"],
    }], "round_1")
    delivered = compile_assignment_work_graph(
        planned, purpose="accomplish", team_snapshot=items[0]["teamSnapshot"]
    )[1]

    assert objective in delivered["brief"]
    assert ROLE_CHARTERS[role] in delivered["brief"]
    assert "Senior level" in delivered["brief"]
    assert delivered["workObjective"] == delivered["brief"]
    assert original == before


def test_teammate_question_returns_an_answer_then_resumes_requester():
    items = assignments()
    state = record_work_result(
        {},
        items[2],
        result(
            "blocked",
            messages=[
                {
                    "kind": "question",
                    "toWorkItemId": "build",
                    "text": "Which input contract did you implement?",
                },
            ],
        ),
    )
    index, waiting = question_transition(items, 2, state)
    assert index == 1
    assert waiting["_relay_question_resume"] == 2
    qid = waiting[QUESTION_ID]
    assert qid.startswith("q_")
    assert f"inReplyTo \"{qid}\"" in waiting["_relay_question_note"]
    assert waiting[QUESTION_LOG] == [{
        "questionId": qid,
        "fromWorkItemId": "verify",
        "fromAgentId": "reviewer",
        "toWorkItemId": "build",
        "toAgentId": "builder",
        "question": "Which input contract did you implement?",
        "status": "open",
    }]
    mismatched = record_work_result(
        waiting,
        items[1],
        result(messages=[{"kind": "answer", "toWorkItemId": "verify", "inReplyTo": "q_other", "text": "Wrong."}]),
        answering=True,
        requester="verify",
        question_id=qid,
    )
    assert question_transition(items, 1, mismatched, reported={"status": "done", "evidence": ["ok"], "messages": [{"kind": "answer", "toWorkItemId": "verify", "inReplyTo": "q_other", "text": "Wrong."}]}) is None
    answer_report = result(
        messages=[
            {
                "kind": "answer",
                "toWorkItemId": "verify",
                "inReplyTo": qid,
                "text": "Empty input is rejected with 400.",
            },
        ]
    )
    answered = record_work_result(
        waiting, items[1], answer_report, answering=True, requester="verify", question_id=qid,
    )
    index, resumed = question_transition(items, 1, answered, reported=answer_report)
    assert index == 2
    assert "_relay_question_resume" not in resumed
    assert QUESTION_ID not in resumed
    assert resumed[QUESTION_LOG][0]["status"] == "answered"
    assert resumed[QUESTION_LOG][0]["answer"] == "Empty input is rejected with 400."
    assert resumed[WORK_RESULTS]["build"]["messages"][-1]["inReplyTo"] == qid
    assert question_transition(items, 2, {**state, "_relay_question_count": 2}) is None


def test_teammate_question_targets_earlier_agent_id_and_stamps_missing_in_reply_to():
    items = assignments()
    state = record_work_result(
        {},
        items[2],
        result(
            "continue",
            messages=[
                {
                    "kind": "question",
                    "toAgentId": "builder",
                    "text": "Does this return 400 or 422?",
                },
            ],
        ),
    )
    index, waiting = question_transition(items, 2, state)
    assert index == 1
    qid = waiting[QUESTION_ID]
    answer_report = result(messages=[{"kind": "answer", "text": "400."}])
    answered = record_work_result(
        waiting, items[1], answer_report, answering=True, requester="verify", question_id=qid,
    )
    assert answered[WORK_RESULTS]["build"]["messages"][-1] == {
        "kind": "answer",
        "text": "400.",
        "toWorkItemId": "verify",
        "inReplyTo": qid,
    }
    resumed_index, resumed = question_transition(items, 1, answered, reported=answer_report)
    assert resumed_index == 2
    assert resumed[QUESTION_LOG][0]["status"] == "answered"


def test_small_request_can_select_no_optional_specialists():
    items = assignments()
    items[1]["required"] = False
    items[2]["required"] = False
    compiled = compile_proposed_plan(items, [], "simple")
    assert [item["assignmentId"] for item in compiled] == ["lead", "final"]


@pytest.mark.parametrize("select_builder", [False, True])
def test_replanned_manifest_dependencies_only_reference_selected_work(select_builder):
    items = assignments()
    for item in items[1:-1]:
        item["required"] = False
    original = compile_assignment_work_graph(
        items, purpose="accomplish", team_snapshot=None
    )
    before = deepcopy(original)
    plan = [{
        "agentId": "builder",
        "objective": "Implement the endpoint",
        "acceptanceCriteria": ["Regression tests pass"],
        "expectedOutputs": ["Endpoint and tests"],
    }] if select_builder else []
    planned = compile_proposed_plan(original, plan, "round_1")
    manifest = create_round_manifest(
        source="lead_plan", purpose="accomplish", address={"kind": "room"},
        assignments=planned, team_snapshot=None,
    )
    work = manifest["workGraph"]["items"]
    assert [item["ownerAgentId"] for item in work] == (
        ["lead", "builder", "lead"] if select_builder else ["lead", "lead"]
    )
    for index, item in enumerate(work):
        assert item["dependsOnWorkItemIds"] == [
            predecessor["workItemId"] for predecessor in work[:index]
        ]
    assert original == before


def test_predecessor_context_is_bounded_and_marks_truncated_evidence():
    import json

    state = {
        WORK_RESULTS: {str(i): result(evidence=["x" * 2000] * 20) for i in range(18)}
    }
    context = predecessor_context(state, list(state[WORK_RESULTS]))
    assert len(json.dumps(context)) < 24000
    assert all(item["evidenceTruncated"] for item in context.values())
    assert set(context) == set(state[WORK_RESULTS])


def test_predecessor_context_includes_bounded_findings_decisions_and_open_items():
    state = {
        WORK_RESULTS: {
            "w1": {
                "status": "continue",
                "note": "Needs follow-up",
                "evidence": ["pytest passed"],
                "findings": [
                    {"workItemId": "impl", "note": "f1 " + "a" * 250},
                    {"workItemId": "impl", "note": "f2"},
                    {"workItemId": "impl", "note": "f3"},
                ],
                "messages": [
                    {"kind": "decision", "text": "Use option A"},
                    {"kind": "decision", "text": "Keep schema unchanged"},
                    {"kind": "decision", "text": "Extra decision"},
                    {"kind": "blocker", "text": "Waiting on fixture"},
                    {"kind": "question", "text": "Confirm export columns"},
                    {"kind": "handoff", "text": "Ignored handoff note"},
                ],
            },
            "w2": {"status": "done", "note": "Clean", "evidence": ["ok"]},
        }
    }
    context = predecessor_context(state, ["w1", "w2"])
    first = context["w1"]
    assert len(first["findings"]) == 2
    assert first["findings"][0]["workItemId"] == "impl"
    assert len(first["findings"][0]["note"]) == 200
    assert first["findingsTruncated"] is True
    assert first["decisions"] == ["Use option A", "Keep schema unchanged"]
    assert first["decisionsTruncated"] is True
    assert first["openItems"] == [
        {"kind": "blocker", "text": "Waiting on fixture"},
        {"kind": "question", "text": "Confirm export columns"},
    ]
    assert "findings" not in context["w2"]
    assert "decisions" not in context["w2"]
    assert "openItems" not in context["w2"]


def test_blocker_reasons_name_no_internal_ids():
    items = assignments()
    state = record_work_result({}, items[1], None)
    reasons = completion_blockers([items[1]], {**state, WORK_PROTOCOL: True})
    assert reasons == ["A required step ended without reporting what it did."]
    assert all(item["assignmentId"] not in " ".join(reasons) for item in items)


def test_plan_error_preserves_a_missing_report_only_for_a_turn_that_ran():
    items = assignments()
    state = record_work_result({WORK_PLAN_ERROR: "Plan refused."}, items[0], None)
    assert completion_blockers(items, {**state, WORK_PROTOCOL: True}) == [
        "Plan refused.", "A required step ended without reporting what it did.",
    ]


def test_steps_stopping_the_same_way_give_one_reason():
    items = assignments()
    reasons = completion_blockers(items[1:3], {WORK_PROTOCOL: True})
    assert reasons == ["A required step ended without reporting what it did."]


@pytest.mark.parametrize(("source", "human"), [("message", True), ("recovery", True), ("schedule", False)])
def test_a_lead_plan_keeps_who_started_the_round(source, human):
    """Adopting a plan replaces the round manifest. A person's round must stay
    one, or it spends the unattended continuation budget."""
    from relay.collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
    from relay.daemon_registry.registry import DaemonNodeRegistry
    from relay.daemon_registry.records import is_human_started_round

    class Controller:
        def record_collaboration_round_started(self, _session_id, _manifest):
            pass

    members = assignments()
    for item in members[1:-1]:
        item["required"] = False
    items = compile_assignment_work_graph(members, purpose="accomplish", team_snapshot=None)
    parent = create_round_manifest(
        source=source, purpose="accomplish", address={"kind": "room"},
        assignments=items, team_snapshot=None, round_id="round_1",
    )
    _planned, state = DaemonNodeRegistry._adopt_lead_plan(
        {"id": "req_1", "sessionId": "ses_1"}, Controller(), items,
        [{
            "agentId": "builder", "objective": "Implement the endpoint",
            "acceptanceCriteria": ["Regression tests pass"], "expectedOutputs": ["Endpoint"],
        }],
        {COLLABORATION_MANIFEST_STATE_KEY: parent},
    )
    assert "_relay_work_plan_error" not in state
    manifest = state[COLLABORATION_MANIFEST_STATE_KEY]
    assert manifest["source"] == "lead_plan"
    assert is_human_started_round(manifest) is human


def test_silent_repair_does_not_close_an_open_finding():
    items = assignments()[1:3]
    finding = {"workItemId": "build", "note": "Empty input crashes"}
    state = record_work_result({}, items[1], result("continue", findings=[finding]))
    _, state = repair_transition(items, 1, state, max_repairs=2)
    for item in items:
        state = record_work_result(state, item, None, completed=True)
    assert "Empty input crashes" in completion_blockers(items, {**state, WORK_PROTOCOL: True})[0]
    state = record_work_result(state, items[1], {"status": "done", "evidence": []})
    assert completion_blockers(items, {**state, WORK_PROTOCOL: True}) == []
