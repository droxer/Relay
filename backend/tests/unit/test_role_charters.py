from __future__ import annotations

import pytest

from relay.core.models import AGENT_ROLE_LEVELS, AGENT_ROLES
from relay.core.role_charters import (
    ROLE_CHARTERS,
    ROLE_LEVEL_CHARTERS,
    UNASSIGNED_CHARTER,
    role_charter,
)


def test_every_role_has_its_own_charter() -> None:
    assert set(ROLE_CHARTERS) == set(AGENT_ROLES)
    assert len(set(ROLE_CHARTERS.values())) == len(AGENT_ROLES)


def test_every_role_level_has_its_own_charter_and_enriches_role_brief() -> None:
    assert set(ROLE_LEVEL_CHARTERS) == set(AGENT_ROLE_LEVELS)
    base = role_charter("security")
    junior = role_charter("security", "junior")
    senior = role_charter("security", "senior")
    assert junior.startswith(base)
    assert "Junior level" in junior
    assert senior.startswith(base)
    assert "Senior level" in senior
    assert role_charter("security", None) == base
    assert role_charter("security", "unknown") == base


@pytest.mark.parametrize(
    ("role", "boundary"),
    [
        ("planner", "Do not implement"),
        ("implementer", "no speculative refactors"),
        ("reviewer", "Do not rewrite the work yourself"),
        ("tester", "leave product defects to the implementer or fixer"),
        ("fixer", "and only those"),
        ("researcher", "Do not design or implement"),
        ("product_manager", "Do not write production code"),
        ("data", "Do not change application behaviour"),
        ("designer", "Do not implement"),
        ("security", "Do not rewrite unrelated features"),
        ("performance", "Do not add premature optimizations"),
        ("writer", "Do not change behaviour to fit the prose"),
        ("devops", "Do not redesign the product"),
    ],
)
def test_a_charter_names_what_the_role_leaves_to_others(role: str, boundary: str) -> None:
    assert boundary in role_charter(role)


def test_one_role_vocabulary_feeds_every_seam() -> None:
    from relay.collaboration import contracts, intake, styles

    assert set(AGENT_ROLES) == set(ROLE_CHARTERS)
    assert set(AGENT_ROLES) == set(contracts.ROLES)
    assert set(AGENT_ROLES) == set(intake.VALID_ROLES)
    assert set(AGENT_ROLES) == set(styles.ROLE_STAGE)


def test_pipeline_reviews_before_release_and_places_unknown_roles_with_implementers() -> None:
    from relay.collaboration.styles import ROLE_STAGE, role_stage

    assert role_stage("tester") < role_stage("reviewer") < role_stage("writer")
    assert role_stage("writer") < role_stage("devops") < role_stage("operations")
    assert role_stage(None) == ROLE_STAGE["implementer"]
    assert role_stage("unknown") == ROLE_STAGE["implementer"]


def test_roles_are_offered_in_the_order_a_pipeline_takes_them() -> None:
    from relay.collaboration.styles import role_stage

    stages = [role_stage(role) for role in AGENT_ROLES]
    assert stages == sorted(stages)


def test_a_member_without_a_role_gets_the_neutral_brief() -> None:
    assert role_charter(None) == UNASSIGNED_CHARTER
    assert role_charter("unknown") == UNASSIGNED_CHARTER
