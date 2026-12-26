from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

import pytest
from relay.core.ids import now_iso
from relay.persistence.skill.store import DatabaseSkillStore
from relay.persistence.skill.objects import LocalSkillObjectStore
from relay.persistence.db_time import parse_db_time
from relay.skills.assignments import (
    SkillAssignmentError,
    assign,
    effective_assignments,
    profile_options,
    set_profile_skill,
    revoke,
)
from relay.skills.rules import SkillValidationError
from sqlalchemy import insert


def _files(name: str = "review") -> list[dict]:
    return [
        {
            "path": "SKILL.md",
            "content": (
                f"---\nname: {name}\ndescription: Reviews code\n---\nReview carefully."
            ).encode(),
        }
    ]


def _store(tmp_path) -> tuple[DatabaseSkillStore, str, str]:
    store = DatabaseSkillStore(
        f"sqlite:///{tmp_path}/relay.db",
        create_schema=True,
        object_store=LocalSkillObjectStore(tmp_path / "skill-objects"),
    )
    alice, bob = str(uuid4()), str(uuid4())
    with store.engine.begin() as conn:
        for user_id, handle in ((alice, "alice"), (bob, "bob")):
            conn.execute(
                insert(store.users).values(
                    id=user_id,
                    handle=handle,
                    display_name=handle.title(),
                    email=None,
                    department_id=None,
                    max_local_computers=None,
                    created_at=parse_db_time(now_iso()),
                    updated_at=parse_db_time(now_iso()),
                    deleted_at=None,
                )
            )
    return store, alice, bob


def _skill(store: DatabaseSkillStore, owner: str, name: str = "review") -> dict:
    return store.create_skill(
        owner,
        {
            "name": name,
            "visibility": "public",
            "source": "authored",
            "files": _files(name),
        },
    )


def test_assignment_store_upserts_and_revokes_scoped_targets(tmp_path):
    store, alice, _ = _store(tmp_path)
    skill = _skill(store, alice)

    first = store.upsert_assignment(
        skill["id"],
        target_type="user",
        target_id=alice,
        mode="optional",
        pin="stable",
        invocation="implicit",
        created_by_user_id=alice,
    )
    second = store.upsert_assignment(
        skill["id"],
        target_type="user",
        target_id=alice,
        mode="required",
        pin="latest",
        invocation="implicit",
        created_by_user_id=alice,
    )

    assert second["id"] == first["id"]
    assert second["mode"] == "required"
    assert store.list_assignments(
        targets=[("user", alice)]
    ) == [second]
    assert store.delete_assignment(second["id"])["id"] == second["id"]
    assert store.list_assignments(skill_id=skill["id"]) == []


class _AgentStore:
    def __init__(self, agents: list[dict]):
        self.agents = {agent["id"]: agent for agent in agents}

    def get_agent(self, agent_id: str):
        return self.agents.get(agent_id)


class _TargetStore:
    def __init__(self, records: list[dict]):
        self.records = {record["id"]: record for record in records}

    def get_team(self, target_id: str):
        return self.records.get(target_id)

    def get_project(self, target_id: str):
        return self.records.get(target_id)

    def list_teams(self, owner_user_id=None):
        return [
            record
            for record in self.records.values()
            if owner_user_id is None
            or record.get("ownerUserId") == owner_user_id
        ]


def _ctx(store, alice: str, bob: str):
    agents = [
        {
            "id": "agent-a",
            "supervisorUserId": alice,
            "enabled": True,
            "skillPolicy": {},
        },
        {
            "id": "agent-b",
            "supervisorUserId": bob,
            "enabled": True,
            "skillPolicy": {},
        },
    ]
    teams = _TargetStore(
        [
            {
                "id": "team-a",
                "ownerUserId": alice,
                "memberAgentIds": ["agent-a"],
                "deletedAt": None,
            },
            {
                "id": "team-b",
                "ownerUserId": bob,
                "memberAgentIds": ["agent-b"],
                "deletedAt": None,
            },
        ]
    )
    projects = _TargetStore(
        [
            {
                "id": "project-a",
                "ownerUserId": alice,
                "members": [{"agentId": "agent-a", "enabled": True}],
                "archivedAt": None,
            }
        ]
    )
    return SimpleNamespace(
        skill_store=store,
        agent_store=_AgentStore(agents),
        team_store=teams,
        project_store=projects,
    )


@pytest.mark.parametrize("mode", ["optional", "suggested"])
def test_explicit_agent_override_suppresses_inherited_automatic_assignment(tmp_path, mode):
    store, alice, bob = _store(tmp_path)
    ctx = _ctx(store, alice, bob)
    skill = _skill(store, alice)
    assign(ctx, skill["id"], "user", alice, alice, invocation="implicit")
    override = assign(ctx, skill["id"], "agent", "agent-a", alice, mode=mode, invocation="explicit")
    agent = ctx.agent_store.get_agent("agent-a")
    assert effective_assignments(ctx, agent) == []
    revoke(ctx, override["id"], alice)
    assert [item["targetType"] for item in effective_assignments(ctx, agent)] == ["user"]


def test_assignment_service_enforces_target_ownership(tmp_path):
    store, alice, bob = _store(tmp_path)
    skill = _skill(store, alice)
    ctx = _ctx(store, alice, bob)

    with pytest.raises(SkillAssignmentError) as error:
        assign(ctx, skill["id"], "agent", "agent-b", alice)
    assert error.value.code == "not-target-owner"

    with pytest.raises(SkillAssignmentError) as error:
        assign(ctx, skill["id"], "user", bob, alice)
    assert error.value.code == "not-target-owner"

    with pytest.raises(SkillAssignmentError) as error:
        assign(ctx, skill["id"], "team", "team-b", alice)
    assert error.value.code == "not-target-owner"


def test_user_team_project_and_agent_assignments_are_dynamic(tmp_path):
    store, alice, bob = _store(tmp_path)
    ctx = _ctx(store, alice, bob)
    user_skill = _skill(store, alice, "user-review")
    team_skill = _skill(store, alice, "team-review")
    project_skill = _skill(store, alice, "project-review")
    agent_skill = _skill(store, alice, "agent-review")

    assign(ctx, user_skill["id"], "user", alice, alice)
    assign(ctx, team_skill["id"], "team", "team-a", alice)
    assign(ctx, project_skill["id"], "project", "project-a", alice)
    assign(ctx, agent_skill["id"], "agent", "agent-a", alice)

    agent = ctx.agent_store.get_agent("agent-a")
    without_project = effective_assignments(ctx, agent)
    with_project = effective_assignments(ctx, agent, project_id="project-a")

    assert {item["skillId"] for item in without_project} == {
        user_skill["id"],
        team_skill["id"],
        agent_skill["id"],
    }
    assert {item["skillId"] for item in with_project} == {
        user_skill["id"],
        team_skill["id"],
        project_skill["id"],
        agent_skill["id"],
    }

    ctx.team_store.records["team-a"]["memberAgentIds"] = []
    assert team_skill["id"] not in {
        item["skillId"] for item in effective_assignments(ctx, agent)
    }


def test_suggested_assignment_is_visible_but_not_auto_delivered(tmp_path):
    store, alice, bob = _store(tmp_path)
    ctx = _ctx(store, alice, bob)
    skill = _skill(store, alice)
    assignment = assign(
        ctx,
        skill["id"],
        "user",
        alice,
        alice,
        mode="suggested",
        invocation="explicit",
    )

    assert assignment["mode"] == "suggested"
    assert effective_assignments(ctx, ctx.agent_store.get_agent("agent-a")) == []


def test_revoke_requires_the_assignment_target_owner(tmp_path):
    store, alice, bob = _store(tmp_path)
    ctx = _ctx(store, alice, bob)
    skill = _skill(store, alice)
    assignment = assign(ctx, skill["id"], "user", alice, alice)

    with pytest.raises(SkillAssignmentError) as error:
        revoke(ctx, assignment["id"], bob)
    assert error.value.code == "not-target-owner"
    assert revoke(ctx, assignment["id"], alice)["id"] == assignment["id"]


def test_profile_preserves_team_and_other_creators_rules(tmp_path):
    store, alice, bob = _store(tmp_path)
    ctx = _ctx(store, alice, bob)
    sid = _skill(store, alice)["id"]
    assign(ctx, sid, "team", "team-a", alice)
    assert profile_options(ctx, alice, "agent-a")[sid] == {"source": "team", "automatic": True}
    with pytest.raises(SkillAssignmentError, match="assignment-changed"):
        set_profile_skill(ctx, alice, "agent-a", sid, None)
    rule = store.upsert_assignment(
        sid, target_type="agent", target_id="agent-a", mode="optional",
        pin="stable", invocation="implicit", created_by_user_id=bob,
    )
    assert "assignmentId" not in profile_options(ctx, alice, "agent-a")[sid]
    with pytest.raises(SkillAssignmentError, match="assignment-changed"):
        set_profile_skill(ctx, alice, "agent-a", sid, rule["id"])
    assert store.get_assignment(rule["id"]) == rule


def test_conditional_profile_writes_recheck_policy_under_lock(tmp_path):
    store, alice, bob = _store(tmp_path)
    ctx = _ctx(store, alice, bob)
    sid = _skill(store, alice)["id"]
    original = assign(ctx, sid, "agent", "agent-a", alice)
    updated = assign(ctx, sid, "agent", "agent-a", alice, invocation="explicit")
    with pytest.raises(SkillValidationError, match="assignment-changed"):
        store.delete_assignment(original["id"], expected=original)
    with pytest.raises(SkillAssignmentError, match="assignment-changed"):
        assign(ctx, sid, "agent", "agent-a", alice, create_only=True)
    assert store.get_assignment(original["id"]) == updated
