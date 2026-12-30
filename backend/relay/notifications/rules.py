"""Which changes become in-app notifications, and who receives them.

Pure functions only: the task store calls ``task_notification_rows`` inside its
write transaction, and the computer watcher calls the computer builders after
it observes a transition. Notices carry facts (ids, names, statuses), never
rendered prose, so the web renders them in the reader's language.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from ..core.computer_identity import computer_id

TASK_COMPLETED = "task_completed"
PROJECT_TASK_DECISION = "project_task_decision"
APPROVAL_REQUESTED = "approval_requested"
QUESTION_REQUESTED = "question_requested"
COMPUTER_STATUS = "computer_status"
COMPUTER_TRANSPORT = "computer_transport"
CLIENT_OUTDATED = "client_outdated"
PERMISSION_REQUESTED = "permission_requested"
# Kinds that the owner can mute. Project decisions always remain in the inbox.
NOTIFICATION_KINDS: tuple[str, ...] = (
    TASK_COMPLETED, APPROVAL_REQUESTED, QUESTION_REQUESTED, PERMISSION_REQUESTED, COMPUTER_STATUS, CLIENT_OUTDATED, COMPUTER_TRANSPORT,
)
DECISION_KINDS = (APPROVAL_REQUESTED, QUESTION_REQUESTED, PERMISSION_REQUESTED, TASK_COMPLETED)


def task_recipients(task: dict[str, Any]) -> list[str]:
    """The task's owner and its human assignee, once each."""
    recipients: list[str] = []
    for key in ("ownerUserId", "assigneeUserId"):
        user_id = task.get(key)
        if isinstance(user_id, str) and user_id and user_id not in recipients:
            recipients.append(user_id)
    return recipients


def task_completion(before: dict[str, Any] | None, after: dict[str, Any]) -> str | None:
    """``review`` or ``done`` when this write finishes the task's work.

    Entering ``review`` means the agents finished and a person should look.
    Entering ``done`` straight from work (a task that needs no acceptance) is
    also a finish; ``review`` → ``done`` is not — that is a person accepting
    it, and they need no notice of their own click. A routine occurrence
    notifies only when it waits for review: a schedule that announced every
    successful run would bury everything else in the inbox.
    """
    if before is None or after.get("isRoutine") or after.get("deletedAt"):
        return None
    status, previous = after.get("status"), before.get("status")
    if status == previous:
        return None
    if status == "review":
        return "review"
    if status == "done" and previous != "review" and not after.get("sourceRoutineId"):
        return "done"
    return None


def status_actors(events: Sequence[dict[str, Any]]) -> set[str]:
    """The people whose own status change this write records."""
    return {
        str(event["actorUserId"]) for event in events
        if event.get("type") == "task.status" and event.get("actorUserId")
    }


def task_notification_rows(
    before: dict[str, Any] | None, after: dict[str, Any], events: Sequence[dict[str, Any]] = (),
) -> list[dict[str, Any]]:
    """Notices for this write; whoever changed the status themself gets none."""
    completion = task_completion(before, after)
    wait = _new_decision_wait(before, after)
    if not completion and not wait:
        return []
    data = {
        "taskId": after["id"],
        "title": after.get("title") or "",
        "status": completion or "waiting_for_human",
        **(
            {"questionId": wait["questionId"], "sessionId": after["waitingSessionId"]}
            if wait else {}
        ),
        **({"number": after["number"]} if after.get("number") is not None else {}),
        **({"projectId": after["projectId"]} if after.get("projectId") else {}),
        **({"sourceRoutineId": after["sourceRoutineId"]} if after.get("sourceRoutineId") else {}),
    }
    actors = status_actors(events)
    kind = TASK_COMPLETED if wait is None else APPROVAL_REQUESTED if wait["kind"] == "approval" else QUESTION_REQUESTED
    return [
        {
            "user_id": user_id,
            "kind": kind,
            "data": data,
            **({"dedupeKey": wait["questionId"]} if wait else {}),
        }
        for user_id in task_recipients(after) if user_id not in actors
    ]


def _new_decision_wait(
    before: dict[str, Any] | None, after: dict[str, Any],
) -> dict[str, Any] | None:
    """A newly opened decision, identified by the question an answer names."""
    wait = _decision_wait(after)
    if not wait or before is None:
        return None
    if (
        before.get("status") == "waiting_for_human"
        and (before.get("waitingRequest") or {}).get("questionId") == wait["questionId"]
    ):
        return None
    return wait


def _decision_wait(after: dict[str, Any]) -> dict[str, Any] | None:
    if after.get("deletedAt") or after.get("isRoutine"):
        return None
    wait = after.get("waitingRequest") or {}
    if (
        after.get("status") != "waiting_for_human"
        or wait.get("kind") not in ("approval", "question")
        or not wait.get("questionId")
        or not after.get("waitingSessionId")
    ):
        return None
    return wait


def project_task_decision_rows(
    task: dict[str, Any], bot_id: str, sequence: int, *, session: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """One owner notice per unresolved checkpoint, unless another prompt already covers it."""
    if _decision_wait(task):
        return []
    if session and (session.get("permissionRequests") or workflow_decision_rows(session)):
        return []
    wait = task.get("waitingRequest") or {}
    key = wait.get("questionId") or sequence
    return [{
        "user_id": task["ownerUserId"], "kind": PROJECT_TASK_DECISION,
        "dedupeKey": f'{task["id"]}/{key}',
        "data": {
            "projectId": task["projectId"], "botAgentId": bot_id, "taskId": task["id"],
            "title": task.get("title") or "", "status": task["status"],
            **({"number": task["number"]} if task.get("number") is not None else {}),
        },
    }]


def workflow_decision_rows(session: dict[str, Any]) -> list[dict[str, Any]]:
    runs = session.get("workflowRuns") or []
    owner = session.get("ownerUserId")
    if not runs or not owner or session.get("archived") or session.get("deletionRequestedAt"):
        return []
    run = runs[-1]
    if run.get("status") in ("completed", "cancelled"):
        return []
    assigned = run["assignments"]
    steps = run.get("parallelSteps") or {assigned[run["currentIndex"]]["workflowStepId"]: run["status"]}
    rows = []
    for step in assigned:
        state = steps.get(step["workflowStepId"])
        if state == "awaiting_approval":
            kind = APPROVAL_REQUESTED
        elif state == "awaiting_input" and not run.get("taskId"):
            kind = QUESTION_REQUESTED
        else:
            continue
        rows.append({"user_id": owner, "kind": kind, "dedupeKey": step["assignmentId"], "data": {
            "sessionId": session["id"], "title": session.get("title"), "projectId": session.get("projectId"),
            "workflowRunId": run["workflowRunId"], "assignmentId": step["assignmentId"], "workflowState": state,
        }})
    return rows


def computer_name(node: dict[str, Any]) -> str:
    return str(node.get("displayName") or node.get("workspaceId") or node["id"])


def computer_status_rows(
    node: dict[str, Any], recipients: list[str], previous: str, current: str,
) -> list[dict[str, Any]]:
    data = {"nodeId": node["id"], "computerName": computer_name(node), "from": previous, "to": current}
    return [{"user_id": user_id, "kind": COMPUTER_STATUS, "data": data} for user_id in recipients]


def client_outdated_rows(
    node: dict[str, Any], recipients: list[str], missing: list[str], *, available_version: str | None = None,
) -> list[dict[str, Any]]:
    data = {"nodeId": node["id"], "computerName": computer_name(node), "missingCapabilities": missing}
    release = {}
    if available_version is not None:
        data["availableVersion"] = available_version
        release = {"dedupeKey": f"{computer_id(node)}:{available_version.split('+', 1)[0]}"}
    return [{"user_id": user_id, "kind": CLIENT_OUTDATED, "data": data, **release} for user_id in recipients]


def permission_request_rows(session: dict[str, Any], request: dict[str, Any]) -> list[dict[str, Any]]:
    """A live run paused on a prompt tells the thread's owner: the run is stuck
    until someone answers, and nothing else on the thread says so to a person
    who is not looking at it. An ownerless legacy thread notifies nobody."""
    owner = session.get("ownerUserId")
    if not isinstance(owner, str) or not owner:
        return []
    data = {
        "sessionId": session["id"],
        "requestId": request["id"],
        "toolName": request["toolName"],
        "agent": request.get("agent"),
        "question": bool(request.get("questions")),
        **({"logicalAgentId": request["logicalAgentId"]} if request.get("logicalAgentId") else {}),
        **({"title": session["title"]} if session.get("title") else {}),
        **({"projectId": session["projectId"]} if session.get("projectId") else {}),
    }
    return [{"user_id": owner, "kind": PERMISSION_REQUESTED, "data": data}]


def transport_notification_rows(node: dict[str, Any], accounts: Sequence[dict[str, Any]], snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    """One facts-only incident brief for the owner, or admins of shared hardware."""
    if not snapshot.get('incident'):
        return []
    recipients = [str(node['userId'])] if node.get('userId') else sorted({str(account.get('userId') or account['id']) for account in accounts if account.get('role') == 'admin'})
    return [{
        'user_id': recipient, 'kind': COMPUTER_TRANSPORT,
        'dedupeKey': f"{snapshot['computerId']}/{snapshot['incident']}",
        'data': {**snapshot, 'computerName': node.get('displayName') or node['id']},
    } for recipient in recipients]
