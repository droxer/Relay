"""Live Thread, Project, and Computer checks for Workflow dispatch."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ...core.computer_identity import computer_id
from ...core.daemon_capabilities import has_capability
from ...core.workflows import snapshot_team_id, workflow_thread_matches_snapshot


def validate_workflow_scope(
    session: dict[str, Any],
    run: dict[str, Any],
    step: dict[str, Any],
    project_store: Any,
    validate: Callable[[dict[str, Any]], None] | None,
) -> None:
    snapshot = run["teamSnapshot"]
    if not workflow_thread_matches_snapshot(session, snapshot):
        raise ValueError("workflow_scope_mismatch")
    if not session.get('projectId'):
        if (snapshot.get('workflowRecordVersion') != 1 or snapshot.get('ownerTeamId')
            or snapshot_team_id(snapshot) is not None or not snapshot.get('computerId')
            or session.get('workspaceLayout') != 'task' or not session.get('workspaceSubpath')):
            raise ValueError('workflow_scope_mismatch')
        if validate is not None:
            validate(snapshot)
        return
    project = project_store.get_project(session["projectId"]) if project_store else None
    if (
        not project
        or project.get("ownerUserId") != session["ownerUserId"]
        or project.get("computerId") != session["computerId"]
        or project.get("workspaceSubpath") != session.get("workspaceSubpath")
    ):
        raise ValueError("workflow_scope_mismatch")
    if project.get("archivedAt") or not project.get("enabled", True):
        raise ValueError("team_workflow_project_disabled")
    enabled_members = {
        member["agentId"] for member in project.get("members", []) if member.get("enabled", True)
    }
    if step["agentId"] not in enabled_members:
        raise ValueError("team_workflow_project_not_member")
    if validate is not None:
        validate(snapshot)


def assert_workflow_node_compatible(sandbox: dict[str, Any] | None, session: dict[str, Any]) -> dict[str, Any]:
    if not sandbox or computer_id(sandbox) != session["computerId"]:
        raise ValueError("workflow_computer_mismatch")
    if session.get('workspaceLayout') == 'task' and (sandbox.get('workspacePath') or '/workspace') != session.get('workspacePath'):
        raise ValueError('workflow_workspace_mismatch')
    if not has_capability(sandbox, "round-result") or not has_capability(sandbox, "workflow-results"):
        raise ValueError("workflow_result_client_update_required")
    return sandbox


def assert_workflow_node_dispatchable(
    sandbox: dict[str, Any], liveness: dict[str, Any], executor_kind: str
) -> None:
    if (
        not liveness["dispatchable"]
        or not liveness["online"]
        or (sandbox.get("agents") or {}).get(executor_kind) != "ready"
        or executor_kind in (sandbox.get("disabledAgents") or [])
    ):
        raise ValueError("workflow_computer_unavailable")
