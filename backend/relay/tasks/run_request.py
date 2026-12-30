"""Run Request fields shared by manual and scheduled Task dispatch."""

from typing import Any

from ..collaboration.manifest import create_round_manifest
from ..persistence.session.protocol import SessionStore
from .placement import task_goal_text
from .workspace import resolve_task_run_workspace


def task_run_request(
    task: dict[str, Any],
    assignments: list[dict[str, Any]],
    *,
    room: bool,
    team_snapshot: dict[str, Any] | None,
    project_snapshot: dict[str, Any] | None,
    node: dict[str, Any] | None,
    session_store: SessionStore,
    claim_id: str | None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Use the resolved node even when a legacy assignment lacks a daemonNodeId."""
    manifest = create_round_manifest(
        source="task",
        purpose="accomplish",
        address=(
            {"kind": "room"}
            if room
            else {
                "kind": "members",
                "agentIds": [item["agentId"] for item in assignments if item.get("agentId")],
            }
        ),
        assignments=assignments,
        team_snapshot=team_snapshot,
        project_snapshot=project_snapshot,
    )
    layout, subpath, bound_session_id = resolve_task_run_workspace(
        task,
        node=node,
        project_snapshot=project_snapshot,
        session_store=session_store,
    )
    # A recorded Thread takes precedence over a continuation, including
    # a Project Thread opened before the first successful dispatch.
    session_id = bound_session_id or session_id
    goal = task_goal_text(task)
    if (project_snapshot and project_snapshot.get("botAgentId")
            and not task.get("isRoutine") and not task.get("sourceRoutineId")):
        goal += ("\nWork toward the Task goal until verified. Try safe alternatives when blocked. "
                 "Use Project Bot consultation when offered. If you still need the owner's decision, "
                 "report blocked with a precise question. Never bypass approvals or repeat risky actions. "
                 "Use relay_task_progress if available. Check for a status question "
                 "at natural checkpoints. Answer with the returned sequence as questionSequence. Report completed milestones and outstanding blockers with a stable "
                 "milestoneId and short summary. Never include secrets or logs. Do not wait for a response.")
    return {
        "taskGoal": goal,
        "_taskAttachments": task.get("attachments", []),
        "assignments": assignments,
        "taskId": task["id"],
        "collaboration": {"manifest": manifest},
        "workspaceLayout": layout,
        **({"workspaceSubpath": subpath} if subpath else {}),
        **({"projectId": project_snapshot["projectId"]} if project_snapshot else {}),
        **({"sessionId": session_id} if session_id else {}),
        **({"idempotencyKey": claim_id} if claim_id else {}),
    }
