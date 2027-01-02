from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

CollaborationPurpose = Literal["accomplish", "discuss", "review"]
RecoveryKind = Literal["rerun", "handoff"]
RUNTIME_FAILURE_HANDOFF = "runtime_failure_handoff"
COLLABORATION_MANIFEST_STATE_KEY = "_relay_collaboration_manifest"
COLLABORATION_FINGERPRINT_STATE_KEY = "_relay_collaboration_fingerprint"
COLLABORATION_MESSAGE_RECEIPT_STATE_KEY = "_relay_message_receipt"
COLLABORATION_ADMISSION_EXPIRED_STATE_KEY = "_relay_collaboration_admission_expired"
COLLABORATION_NEW_SESSION_STATE_KEY = "_relay_collaboration_new_session"
COLLABORATION_ADMISSION_EXPIRED_OUTCOME = (
    "Collaboration admission expired before the round started."
)
COLLABORATION_ADMISSION_EXPIRED_ERROR = "Collaboration admission expired before its authoritative round event was committed."


def project_id_for_task_handoff(manifest: dict[str, Any], task_id: str | None) -> str | None:
    if task_id and manifest.get("handoffContext"):
        project_id = (manifest.get("projectSnapshot") or {}).get("projectId")
        if isinstance(project_id, str) and project_id:
            return project_id
    return None


class CollaborationIdempotencyError(ValueError):
    """The caller reused an admission key for a different semantic request."""


class MessageReceiptUnavailableError(ValueError):
    """An older message is recorded, but its original request cannot be verified."""


@dataclass(frozen=True)
class MessageIntent:
    thread_id: str
    text: str
    attachment_ids: tuple[str, ...] = ()
    purpose: CollaborationPurpose = "accomplish"
    # Empty addresses the whole room. Several ids address several agents in one
    # round; agents that are not yet participants join the thread by being
    # addressed.
    address_agent_ids: tuple[str, ...] = ()
    # A team on the thread's computer that runs this round instead. Exclusive
    # with `address_agent_ids`; the thread keeps its own team (if any).
    address_team_id: str | None = None
    idempotency_key: str | None = None
    user_message_id: str | None = None
    # A collaboration style for this one round; None uses the team's style.
    style: str | None = None
    # The wait this message answers (`waitingRequest.questionId`). Set, the
    # message resumes the task only while that is still the question it waits
    # on; a stale id is refused rather than answering a newer question.
    question_id: str | None = None
    # With `question_id` naming an approval wait: approve the held step.
    # Any other answer to an approval asks for changes (ADR-023).
    approve: bool = False
    # Internal only. HTTP message requests never set this.
    automation_report: bool = False
    deliberation: dict[str, Any] | None = None
    delegate_agent_id: str | None = None
    goal_mode: Any = None
    confirmed_discussion_ids: Any = None
    # Explicit feedback from Task Review is scoped to the reviewed work.
    review_revision: str | None = None


@dataclass(frozen=True)
class RecoveryIntent:
    thread_id: str
    kind: RecoveryKind
    target_agent_id: str
    mode: str = "action"
    note: str | None = None
    idempotency_key: str | None = None
    # A rerun may pick its agent's runtime conversation back up.
    resume: bool = False


@dataclass(frozen=True)
class RunIntent:
    """Compatibility input while legacy callers migrate off assignments."""

    task_goal: str
    session_id: str | None
    raw_assignments: list[dict[str, Any]] | None
    connection_grants: list[dict[str, Any]] | None = None
    attachment_ids: tuple[str, ...] = ()
    mode: str = "action"
    requested_team_id: str | None = None
    requested_project_id: str | None = None
    requested_node_id: str | None = None
    idempotency_key: str | None = None
    user_message_id: str | None = None
    decision: dict[str, Any] | None = None
    source: str = "legacy"
    style: str | None = None
    # A project setup round: the intent, candidate agents, and any earlier
    # proposal the setup agent drafts from (projects/setup.py).
    project_setup: dict[str, Any] | None = None
    task_id: str | None = None
    goal_mode: Any = None
    confirmed_discussion_ids: Any = None
