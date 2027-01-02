import hashlib
from copy import deepcopy
import json
from dataclasses import asdict
from types import SimpleNamespace

from relay.collaboration.models import MessageIntent, RunIntent
from relay.collaboration.intake import _request_fingerprint, _scoped_idempotency_key
from relay.collaboration.service import CollaborationConductor
from relay.collaboration.manifest import compile_assignment_work_graph, create_round_manifest
from relay.teams.dispatch import team_member_assignments


def test_addressed_agent_placement_follows_replacement_runtime_on_same_computer() -> (
    None
):
    placement = {
        "id": "placement_1",
        "agentId": "agent_1",
        "daemonNodeId": "runtime_old",
        "computerId": "device:alice:machine-1",
        "desiredState": "active",
    }
    ctx = SimpleNamespace(
        agent_placement_store=SimpleNamespace(
            list_placements=lambda **_kwargs: [placement]
        ),
        agent_store=SimpleNamespace(
            get_agent=lambda _agent_id: {"displayName": "Builder"}
        ),
    )
    conductor = CollaborationConductor(ctx)

    conductor._assert_addressed_agents_on_node(
        [{"agentId": "agent_1"}],
        [],
        "runtime_new",
        [
            {
                "id": "runtime_new",
                "userId": "alice",
                "workspaceId": "machine-1",
            }
        ],
    )


def test_round_manifest_names_its_versioned_protocol_contract() -> None:
    manifest = create_round_manifest(
        source="message",
        purpose="discuss",
        address={"kind": "room"},
        assignments=[
            {
                "assignmentId": "assignment_1",
                "agentId": "agent_1",
                "mode": "ask",
                "phase": "discussion",
            }
        ],
        team_snapshot=None,
        collaboration_id="col_1",
        round_id="round_1",
    )

    assert manifest["contract"] == {
        "name": "relay.collaboration.round",
        "version": 2,
    }
    assert manifest["strategy"] == "room"
    assert manifest["completionPolicy"] == "synthesize"
    assert manifest["workGraph"] == {
        "contract": {
            "name": "relay.collaboration.work-graph",
            "version": 1,
        },
        "items": [
            {
                "workItemId": "assignment_1",
                "assignmentId": "assignment_1",
                "ownerAgentId": "agent_1",
                "delegationAuthority": "conductor",
                "kind": "discussion",
                "objective": "Contribute to the team's discussion.",
                "dependsOnWorkItemIds": [],
                "required": True,
            }
        ],
        "completion": {
            "kind": "synthesize",
            "resultOwnerWorkItemId": "assignment_1",
        },
        "delegationPolicy": {
            "authority": "conductor",
            "policy": "sequential-role-delegation-v1",
        },
    }


def test_round_manifest_makes_delegated_subtasks_and_review_dependencies_explicit() -> (
    None
):
    manifest = create_round_manifest(
        source="task",
        purpose="accomplish",
        address={"kind": "room"},
        assignments=[
            {
                "assignmentId": "coordinate",
                "agentId": "lead",
                "mode": "action",
                "phase": "execution",
                "coordinator": True,
                "brief": "Coordinate the delivery.",
            },
            {
                "assignmentId": "implement",
                "agentId": "builder",
                "mode": "action",
                "phase": "execution",
                "role": "implementer",
                "brief": "Implement the change.",
            },
            {
                "assignmentId": "review",
                "agentId": "reviewer",
                "mode": "review",
                "phase": "review",
                "role": "reviewer",
                "brief": "Review the completed change.",
            },
        ],
        team_snapshot={
            "teamId": "team_1",
            "teamRevision": "revision_1",
            "memberAgentIds": ["lead", "builder", "reviewer"],
            "leadAgentId": "lead",
        },
        collaboration_id="col_1",
        round_id="round_1",
    )

    assert manifest["workGraph"]["items"] == [
        {
            "workItemId": "coordinate",
            "assignmentId": "coordinate",
            "ownerAgentId": "lead",
            "delegationAuthority": "conductor",
            "kind": "coordination",
            "objective": "Coordinate the delivery.",
            "dependsOnWorkItemIds": [],
            "required": True,
        },
        {
            "workItemId": "implement",
            "assignmentId": "implement",
            "ownerAgentId": "builder",
            "delegationAuthority": "conductor",
            "kind": "implementation",
            "objective": (
                "Implement the change. Own delegated work item 2 of 3; "
                "use predecessor results and do not duplicate another item."
            ),
            "dependsOnWorkItemIds": ["coordinate"],
            "required": True,
        },
        {
            "workItemId": "review",
            "assignmentId": "review",
            "ownerAgentId": "reviewer",
            "delegationAuthority": "conductor",
            "kind": "review",
            "objective": (
                "Review the completed change. Own delegated work item 3 of 3; "
                "use predecessor results and do not duplicate another item."
            ),
            "dependsOnWorkItemIds": ["coordinate", "implement"],
            "required": True,
        },
    ]
    assert manifest["workGraph"]["completion"] == {
        "kind": "all_required",
        "resultOwnerWorkItemId": "review",
    }


def test_work_graph_keeps_legacy_executor_only_assignments_compatible() -> None:
    manifest = create_round_manifest(
        source="legacy",
        purpose="accomplish",
        address={"kind": "members", "agentIds": []},
        assignments=[
            {
                "assignmentId": "legacy_assignment",
                "agent": "codex",
                "executorKind": "codex",
                "mode": "action",
            }
        ],
        team_snapshot=None,
    )

    assert manifest["workGraph"]["items"][0]["ownerAgentId"] == (
        "legacy-executor:codex"
    )


def test_addressed_lead_discussion_remains_a_discussion_work_item() -> None:
    manifest = create_round_manifest(
        source="message",
        purpose="discuss",
        address={"kind": "members", "agentIds": ["lead"]},
        assignments=[
            {
                "assignmentId": "lead_discussion",
                "agentId": "lead",
                "mode": "ask",
                "phase": "discussion",
                "coordinator": True,
            }
        ],
        team_snapshot={
            "teamId": "team_1",
            "memberAgentIds": ["lead"],
            "leadAgentId": "lead",
        },
    )

    assert manifest["workGraph"]["items"][0]["kind"] == "discussion"


def test_independent_discussion_scope_does_not_claim_predecessors() -> None:
    manifest = create_round_manifest(
        source="message",
        purpose="discuss",
        address={"kind": "room"},
        assignments=[
            {
                "assignmentId": "opinion_1",
                "agentId": "agent_1",
                "mode": "ask",
            },
            {
                "assignmentId": "opinion_2",
                "agentId": "agent_2",
                "mode": "ask",
            },
        ],
        team_snapshot=None,
    )

    second = manifest["workGraph"]["items"][1]
    assert second["dependsOnWorkItemIds"] == []
    assert "independently eligible" in second["objective"]
    assert "predecessor results" not in second["objective"]


def test_assignment_phase_is_derived_instead_of_trusting_legacy_input() -> None:
    [assignment] = CollaborationConductor._compile_assignments(
        [
            {
                "agentId": "lead",
                "mode": "action",
                "role": "reviewer",
                "phase": "review",
            }
        ],
        "team_1",
        {"lead"},
        {
            "teamId": "team_1",
            "memberAgentIds": ["lead"],
            "leadAgentId": "lead",
        },
    )

    assert assignment["phase"] == "execution"


def test_message_id_is_the_default_idempotency_key() -> None:
    prepared = CollaborationConductor._prepare(
        MessageIntent(
            thread_id="thread_1",
            text="continue",
            user_message_id="message_1",
        )
    )

    assert prepared.idempotency_key == "message_1"


def test_idempotency_scope_separates_actors_and_threads() -> None:
    assert _scoped_idempotency_key("alice", "thread_1", "retry_1") != (
        _scoped_idempotency_key("bob", "thread_1", "retry_1")
    )
    assert _scoped_idempotency_key("alice", "thread_1", "retry_1") != (
        _scoped_idempotency_key("alice", "thread_2", "retry_1")
    )


def test_request_fingerprint_rejects_reusing_a_key_for_different_intent() -> None:
    first = CollaborationConductor._prepare(
        MessageIntent(
            thread_id="thread_1",
            text="first request",
            idempotency_key="retry_1",
        )
    )
    second = CollaborationConductor._prepare(
        MessageIntent(
            thread_id="thread_1",
            text="different request",
            idempotency_key="retry_1",
        )
    )

    assert _request_fingerprint(first) != _request_fingerprint(second)


def test_team_discussion_survives_assignment_compilation() -> None:
    """A discuss round must reach the agents as a discussion, not as action work.

    `team_member_assignments` and `_compile_assignments` meet here; a mode
    dropped at that seam silently turns a question into workspace work.
    """
    team = {
        "id": "team_1",
        "leadAgentId": "lead",
        "memberAgentIds": ["lead", "support"],
        "updatedAt": "2026-08-08T00:00:00Z",
    }
    agents = [
        {"id": "lead", "executorKind": "codex", "defaultRole": "planner"},
        {"id": "support", "executorKind": "claude", "defaultRole": "reviewer"},
    ]
    raw = team_member_assignments(agents, mode="ask", team=team)

    compiled = CollaborationConductor._compile_assignments(
        raw, "team_1", {"lead", "support"}, raw[0]["teamSnapshot"]
    )

    assert [item["mode"] for item in compiled] == ["ask", "ask"]
    assert [item["phase"] for item in compiled] == ["discussion", "discussion"]


def test_compiling_an_already_compiled_round_changes_nothing() -> None:
    """The conductor compiles, then `create_round_manifest` compiles again.

    That second pass must stay a no-op: re-decorating an objective would
    restate the work-item preamble every time the manifest is built.
    """
    assignments = [
        {"assignmentId": "a1", "agentId": "lead", "mode": "action"},
        {"assignmentId": "a2", "agentId": "support", "mode": "action"},
    ]
    once = compile_assignment_work_graph(
        assignments, purpose="accomplish", team_snapshot=None
    )

    assert (
        compile_assignment_work_graph(
            once, purpose="accomplish", team_snapshot=None
        )
        == once
    )


def test_partial_work_graph_metadata_is_completed_before_manifest_creation() -> None:
    """A legacy workItemId alone is not a complete versioned work graph."""
    manifest = create_round_manifest(
        source="legacy",
        purpose="accomplish",
        address={"kind": "members", "agentIds": ["agent_1"]},
        assignments=[
            {
                "assignmentId": "assignment_1",
                "agentId": "agent_1",
                "workItemId": "legacy_item",
            }
        ],
        team_snapshot=None,
    )

    assert manifest["workGraph"]["items"] == [
        {
            "workItemId": "assignment_1",
            "assignmentId": "assignment_1",
            "ownerAgentId": "agent_1",
            "delegationAuthority": "conductor",
            "kind": "implementation",
            "objective": "Implement a distinct part of the shared goal.",
            "dependsOnWorkItemIds": [],
            "required": True,
        }
    ]


def _styled_manifest(style: str, **snapshot_extra):
    roster = [
        {"id": "lead", "executorKind": "codex", "defaultRole": "planner"},
        {"id": "dev", "executorKind": "codex", "defaultRole": "implementer"},
        {"id": "qa", "executorKind": "claude", "defaultRole": "reviewer"},
    ]
    team = {"id": "team_1", "leadAgentId": "lead", "memberAgentIds": ["lead", "dev", "qa"], "memberConfigs": {}}
    assignments = [
        {**item, "assignmentId": f"a{index}"}
        for index, item in enumerate(team_member_assignments(roster, team=team, style=style))
    ]
    snapshot = {**assignments[0]["teamSnapshot"], **snapshot_extra}
    return create_round_manifest(
        source="message", purpose="accomplish", address={"kind": "room"},
        assignments=compile_assignment_work_graph(assignments, purpose="accomplish", team_snapshot=snapshot),
        team_snapshot=snapshot,
    )


def test_manifest_records_the_style_and_its_policy() -> None:
    manifest = _styled_manifest("build_review")
    assert manifest["style"] == "build_review"
    assert manifest["workGraph"]["delegationPolicy"]["policy"] == "build-review-v1"
    assert [item["kind"] for item in manifest["workGraph"]["items"]] == ["implementation", "synthesis"]


def test_manifest_records_a_fallback() -> None:
    manifest = _styled_manifest("solo", styleFallbackFrom="build_review")
    assert manifest["style"] == "solo"
    assert manifest["styleFallbackFrom"] == "build_review"
    assert manifest["workGraph"]["delegationPolicy"]["policy"] == "solo-v1"


def test_lead_led_manifest_keeps_its_policy() -> None:
    manifest = _styled_manifest("lead_led")
    assert manifest["style"] == "lead_led"
    assert manifest["workGraph"]["delegationPolicy"]["policy"] == "sequential-role-delegation-v1"


def test_manifest_without_a_team_has_no_style() -> None:
    manifest = create_round_manifest(
        source="message", purpose="accomplish", address={"kind": "room"},
        assignments=[{"assignmentId": "a", "agentId": "x", "mode": "action"}], team_snapshot=None,
    )
    assert "style" not in manifest


def test_lead_is_coordinator_only_in_lead_led_rounds() -> None:
    conductor = CollaborationConductor(SimpleNamespace())
    for style, expected in (("lead_led", True), ("build_review", False), ("pipeline", False)):
        snapshot = {"teamId": "t", "leadAgentId": "lead", "collaborationStyle": style}
        [compiled] = conductor._compile_assignments(
            [{"agentId": "lead", "mode": "action", "role": "implementer"}], "t", {"lead"}, snapshot
        )
        assert bool(compiled.get("coordinator")) is expected, style
    legacy = {"teamId": "t", "leadAgentId": "lead"}
    [compiled] = conductor._compile_assignments([{"agentId": "lead", "mode": "action"}], "t", {"lead"}, legacy)
    assert compiled["coordinator"] is True


def test_fingerprint_without_style_matches_the_pre_style_shape() -> None:
    plain = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi"))
    styled = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi", style="solo"))
    assert plain.style is None
    assert _request_fingerprint(plain) != _request_fingerprint(styled)
    answer = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi", question_id="q_1"))
    # Answering a question is a different request from saying the same words.
    assert _request_fingerprint(plain) != _request_fingerprint(answer)
    approval = CollaborationConductor._prepare(
        MessageIntent(thread_id="t", text="hi", question_id="q_1", approve=True)
    )
    # Approving is a different request from answering with the same words.
    assert _request_fingerprint(answer) != _request_fingerprint(approval)
    delegated = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi", delegate_agent_id="b"))
    assert _request_fingerprint(plain) != _request_fingerprint(delegated)
    confirmed = CollaborationConductor._prepare(
        MessageIntent(thread_id="t", text="hi", confirmed_discussion_ids=["bot", "a"])
    )
    assert _request_fingerprint(plain) != _request_fingerprint(confirmed)
    rework = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi", review_revision="a" * 64))
    newer = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi", review_revision="b" * 64))
    assert _request_fingerprint(plain) != _request_fingerprint(rework)
    assert _request_fingerprint(rework) != _request_fingerprint(newer)
    goal = CollaborationConductor._prepare(
        MessageIntent(thread_id="t", text="hi", goal_mode={"criteria": ["hi"]})
    )
    assert _request_fingerprint(plain) != _request_fingerprint(goal)
    legacy_payload = {
        k: v for k, v in asdict(plain).items()
        if k not in (
            "idempotency_key", "style", "project_setup", "question_id", "review_revision", "approve", "goal_mode",
            "task_id", "attachment_ids", "connection_grants", "delegate_agent_id", "confirmed_discussion_ids",
        )
    }
    legacy = hashlib.sha256(
        json.dumps(legacy_payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()
    ).hexdigest()
    assert _request_fingerprint(plain) == legacy
    pictured = CollaborationConductor._prepare(MessageIntent(thread_id="t", text="hi", attachment_ids=("image-a",)))
    assert _request_fingerprint(plain) != _request_fingerprint(pictured)



def test_setup_draft_identity_does_not_change_the_request_fingerprint() -> None:
    def prepare(draft_id: str | None, intent: str = "Launch"):
        return CollaborationConductor._prepare(RunIntent(
            task_goal="Set up the project", session_id=None, requested_project_id="p",
            raw_assignments=[{"agentId": "lead"}], source="project_setup",
            project_setup={"intent": intent, **({"draftId": draft_id} if draft_id else {})},
        ))

    first = prepare("first")
    assert _request_fingerprint(first) == _request_fingerprint(prepare("retry"))
    assert _request_fingerprint(first) == _request_fingerprint(prepare(None))
    assert _request_fingerprint(first) != _request_fingerprint(prepare("first", "Revise"))


def test_setup_task_identity_does_not_change_the_request_fingerprint() -> None:
    def prepare(task_id: str | None):
        return CollaborationConductor._prepare(RunIntent(
            task_goal="Set up the project", session_id=None, requested_project_id="p",
            raw_assignments=[{"agentId": "lead"}], source="project_setup",
            project_setup={"intent": "Launch"}, task_id=task_id,
        ))

    assert _request_fingerprint(prepare("task_a")) == _request_fingerprint(prepare("task_b"))
    assert _request_fingerprint(prepare("task_a")) == _request_fingerprint(prepare(None))


def test_a_setup_round_without_a_task_is_refused() -> None:
    import pytest

    from relay.collaboration.errors import CollaborationError

    intent = CollaborationConductor._prepare(RunIntent(
        task_goal="Set up the project", session_id=None, requested_project_id="p",
        raw_assignments=[{"agentId": "lead"}], source="project_setup",
        project_setup={"intent": "Launch"},
    ))
    with pytest.raises(CollaborationError) as refused:
        CollaborationConductor(SimpleNamespace())._round_work_scope(intent, None, False, None)
    assert refused.value.code == "project_setup_task_required"


def _round_team_conductor(roster: list[str]) -> CollaborationConductor:
    team_store = SimpleNamespace(get_team=lambda _team_id: {"memberAgentIds": roster})
    return CollaborationConductor(SimpleNamespace(team_store=team_store))


def test_round_team_is_the_addressed_team_when_one_is_named() -> None:
    conductor = _round_team_conductor(["lead"])
    assert conductor._round_team_id("team_a", "team_b", None, retargetable=True) == "team_b"


def test_round_team_stays_the_thread_team_for_its_own_members() -> None:
    conductor = _round_team_conductor(["lead", "helper"])
    addressed = [{"agentId": "helper"}]
    assert conductor._round_team_id("team_a", None, addressed, retargetable=True) == "team_a"


def test_round_team_is_dropped_when_a_message_addresses_an_outsider() -> None:
    conductor = _round_team_conductor(["lead"])
    addressed = [{"agentId": "lead"}, {"agentId": "outsider"}]
    assert conductor._round_team_id("team_a", None, addressed, retargetable=True) is None


def test_recovery_keeps_the_strict_thread_team() -> None:
    conductor = _round_team_conductor(["lead"])
    addressed = [{"agentId": "outsider"}]
    assert conductor._round_team_id("team_a", None, addressed, retargetable=False) == "team_a"


def test_pipeline_honours_a_member_marked_optional() -> None:
    agents = [
        {"id": "lead", "executorKind": "codex", "defaultRole": "implementer"},
        {"id": "tester", "executorKind": "claude", "defaultRole": "tester"},
        {"id": "reviewer", "executorKind": "claude", "defaultRole": "reviewer"},
    ]
    team = {
        "id": "team",
        "leadAgentId": "lead",
        "memberConfigs": {"tester": {"required": False}, "reviewer": {"required": False}},
    }

    assignments = team_member_assignments(agents, team=team, style="pipeline")

    required = {item["agentId"]: item["required"] for item in assignments}
    assert required == {"lead": True, "tester": False, "reviewer": True}


def test_team_assignments_leave_their_inputs_untouched() -> None:
    agents = [
        {"id": "lead", "executorKind": "codex"},
        {"id": "builder", "executorKind": "claude"},
    ]
    team = {
        "id": "team",
        "leadAgentId": "lead",
        "memberConfigs": {"builder": {"responsibility": "Own the API"}},
    }
    before = deepcopy((agents, team))

    assignments = team_member_assignments(agents, team=team)

    assert (agents, team) == before
    assert all(item["teamSnapshot"]["workContractVersion"] == 1 for item in assignments)
    assert assignments[1]["brief"].endswith("Responsibility: Own the API")


def test_client_assignments_choose_participants_not_their_authority() -> None:
    """`/agent-runs` items are untrusted: a caller may pick who takes part and
    narrow their brief, but never mint identities or rewrite the work gates."""
    prepared = CollaborationConductor._prepare(
        RunIntent(
            task_goal="ship it",
            session_id="thread_1",
            raw_assignments=[
                {
                    "agentId": "builder",
                    "mode": "action",
                    "role": "implementer",
                    "brief": "Do the API part.",
                    "assignmentId": "shared",
                    "required": False,
                    "coordinator": True,
                    "synthesizer": True,
                    "acceptanceCriteria": [],
                    "expectedOutputs": [],
                    "teamSnapshot": {"teamId": "forged"},
                    "phase": "review",
                },
                "not-an-object",
            ],
        )
    )

    assert prepared.raw_assignments == [
        {
            "agentId": "builder",
            "mode": "action",
            "role": "implementer",
            "brief": "Do the API part.",
        },
        "not-an-object",
    ]


def test_compiled_assignments_always_get_fresh_distinct_ids() -> None:
    compiled = CollaborationConductor._compile_assignments(
        [
            {"agentId": "lead", "mode": "action", "assignmentId": "shared"},
            {"agentId": "support", "mode": "action", "assignmentId": "shared"},
        ],
        None,
        set(),
        None,
    )

    ids = [item["assignmentId"] for item in compiled]
    assert len(set(ids)) == 2
    assert "shared" not in ids
