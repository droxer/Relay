"""The shared dispatch request must preserve workspace and claim identity."""

from unittest.mock import Mock

import pytest

from relay.tasks.run_request import task_run_request


@pytest.mark.parametrize("room", [False, True])
def test_request_uses_one_recorded_workspace_even_when_a_continuation_is_provided(room):
    store = Mock()
    store.get_session_header.return_value = {
        "daemonNodeId": "one",
        "workspaceLayout": "task",
        "workspaceSubpath": "tasks/original",
    }
    request = task_run_request(
        {"id": "tsk", "title": "Build", "linkedSessionIds": ["original"], "attachments": ["file"]},
        [{"assignmentId": "a1", "agent": "codex", "agentId": "agent"}],
        room=room,
        team_snapshot=None,
        project_snapshot=None,
        node={"id": "one", "capabilities": ["task-workspaces"]},
        session_store=store,
        claim_id="claim",
        session_id="continuation",
    )
    store.get_session_header.assert_called_once_with("original")
    assert request["sessionId"] == "original"
    assert request["workspaceSubpath"] == "tasks/original"
    assert request["idempotencyKey"] == "claim"
    assert request["_taskAttachments"] == ["file"]
    assert request["collaboration"]["manifest"]["address"] == (
        {"kind": "room"} if room else {"kind": "members", "agentIds": ["agent"]}
    )


def test_project_request_preserves_continuation_without_a_recorded_thread():
    request = task_run_request(
        {"id": "tsk", "title": "Build"},
        [{"assignmentId": "a1", "agent": "codex"}],
        room=True,
        team_snapshot=None,
        project_snapshot={"projectId": "p", "projectRevision": 1, "workspaceSubpath": "projects/p"},
        node={"id": "one", "capabilities": ["project-workspaces"]},
        session_store=Mock(),
        claim_id=None,
        session_id="continuation",
    )
    assert request["sessionId"] == "continuation"
    assert request["projectId"] == "p"
    assert request["workspaceLayout"] == "project"
    assert "idempotencyKey" not in request
