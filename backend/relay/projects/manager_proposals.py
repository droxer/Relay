"""Typed proposals: Agents stage; only the owner applies domain mutations."""
from __future__ import annotations

from datetime import date
from typing import Any

from ..core.ids import new_database_id, now_iso
from ..core.project_roles import project_bot_id
from ..persistence.reporting.supervision import subscription
from ..security.actor import Actor
from ..tasks.creation import TaskCreateRequest, create_task
from ..tasks.prerequisites import PREREQUISITES_MAX
from ..tasks.requests import TaskRequestReader
from ..tasks.update import TaskPatchRequest, update_task
from .manager import ManagerError
from .manager_reads import scoped_task, task_revision
from .runtime import project_work_error
from .workflow import eligible_proposal_workflow

ASSIGNMENT_FIELDS = ("assignedAgentId", "assignedTeamId", "assignedWorkflowId")
FIELDS = {"title", "description", "priority", "dueDate", "tags", "assignedAgentId", "assignedTeamId"}


def checked_fields(raw: Any, *, create: bool = False) -> dict[str, Any]:
    allowed = FIELDS | {"assignedWorkflowId"} if create else FIELDS
    if not isinstance(raw, dict) or not raw or set(raw) - allowed:
        raise ManagerError("manager_fields_invalid", 400)
    if "assignedWorkflowId" in raw:
        identity = raw["assignedWorkflowId"]
        if not isinstance(identity, str) or not identity.strip() or len(identity) > 128:
            raise ManagerError("manager_assignment_invalid", 400)
    if sum(bool(raw.get(key)) for key in ASSIGNMENT_FIELDS) > 1:
        raise ManagerError("manager_assignment_invalid", 400)
    for key, value in raw.items():
        if key in ("title", "description") and (not isinstance(value, str) or len(value) > 20000):
            raise ManagerError("manager_text_invalid", 400)
        if key in ("assignedAgentId", "assignedTeamId") and value is not None and not isinstance(value, str):
            raise ManagerError("manager_assignment_invalid", 400)
    if (create or "title" in raw) and (not str(raw.get("title", "")).strip() or len(raw["title"]) > 200):
        raise ManagerError("manager_title_invalid", 400)
    if "priority" in raw and raw["priority"] not in ("low", "normal", "high"):
        raise ManagerError("manager_priority_invalid", 400)
    if "tags" in raw:
        tags = raw["tags"]
        if not isinstance(tags, list) or len(tags) > 50 or any(
            not isinstance(tag, str) or len(tag) > 100 for tag in tags
        ):
            raise ManagerError("manager_tags_invalid", 400)
    if raw.get("dueDate") is not None:
        try:
            date.fromisoformat(raw["dueDate"])
        except (ValueError, TypeError) as error:
            raise ManagerError("manager_date_invalid", 400) from error
    return dict(raw)


def _proposal_fields(raw: Any, kind: str, project: dict[str, Any]) -> dict[str, Any]:
    if kind == "prerequisites":
        if isinstance(raw, dict) and "assignedWorkflowId" in raw:
            raise ManagerError("manager_fields_invalid", 400)
        return {}
    fields = checked_fields(raw, create=kind == "create")
    agent = fields.get("assignedAgentId")
    if agent and agent.strip() == project.get("botAgentId"):
        raise ManagerError("project_bot_cannot_take_tasks", 400)
    return fields


def _workflow_version(ctx: Any, project: dict[str, Any], identity: str, *, lock: bool = False) -> int:
    definition = ctx.workflow_store.get_workflow(identity, lock=lock)
    if not definition or not eligible_proposal_workflow(ctx, project, definition):
        raise ManagerError("manager_workflow_unavailable")
    return definition["version"]


def _review_assignment(ctx: Any, project: dict[str, Any], op: dict[str, Any],
                       fields: dict[str, Any], reviews: dict[str, Any]) -> dict[str, Any]:
    identity = fields.get("assignedWorkflowId")
    if not identity and not op["fields"].get("assignedWorkflowId"):
        if op["id"] in reviews:
            raise ManagerError("manager_assignment_invalid", 400)
        return op
    review = reviews.get(op["id"])
    if not identity:
        if op["id"] not in reviews or review is not None:
            raise ManagerError("manager_workflow_review_required")
        return {key: value for key, value in op.items() if key != "workflowVersion"}
    if (not isinstance(review, dict) or review.get("id") != identity
            or type(review.get("version")) is not int):
        raise ManagerError("manager_workflow_review_required")
    version = _workflow_version(ctx, project, identity, lock=True)
    if version != review["version"]:
        raise ManagerError("manager_workflow_stale")
    return {**op, "workflowVersion": version}


def _ids(raw: Any) -> list[str]:
    if not isinstance(raw, list) or len(raw) > PREREQUISITES_MAX or any(
        not isinstance(x, str) or not x.strip() or len(x) > 100 for x in raw
    ):
        raise ManagerError("manager_prerequisites_invalid", 400)
    return list(dict.fromkeys(raw))


def _dependencies(raw: Any) -> tuple[list[str], list[str]]:
    if not isinstance(raw, dict) or set(raw) != {"after", "afterTaskIds"}:
        raise ManagerError("manager_prerequisites_invalid", 400)
    after, ids = _ids(raw["after"]), _ids(raw["afterTaskIds"])
    if len(after) + len(ids) > PREREQUISITES_MAX:
        raise ManagerError("manager_prerequisites_invalid", 400)
    return after, ids


def _discussion_refs(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    question = None
    openings: dict[str, dict[str, Any]] = {}
    refs = []
    for event in events:
        if event["type"] == "user.message":
            question = event
        elif event["type"] == "collaboration.round.started" and question:
            openings.setdefault(event["manifest"]["roundId"], question)
        ending = event.get("discussionEnd") or {}
        round_id = ending.get("roundId")
        if round_id and ending.get("reason") == "natural" and event.get("agentMessages"):
            if opening := openings.pop(round_id, None):
                refs.append({"roundId": round_id, "messageId": opening["id"], "timestamp": opening["timestamp"]})
    return refs[-20:][::-1]


def stage_proposal(ctx: Any, project: dict[str, Any], command: dict[str, Any], raw: Any) -> dict[str, Any]:
    if not isinstance(raw, list) or not 1 <= len(raw) <= 20:
        raise ManagerError("manager_operations_invalid", 400)
    with ctx.project_store.manager_transaction(project["id"]) as current:
        if code := project_work_error(current):
            raise ManagerError(code)
        agent_id = command.get("logicalAgentId")
        if agent_id and (current.get("botAgentId") != agent_id or not any(
            m.get("agentId") == agent_id and m.get("enabled", True) for m in current.get("members") or []
        )):
            raise ManagerError("project_manager_required", 403)
        operations = []
        keys: set[str] = set()
        for index, item in enumerate(raw):
            if not isinstance(item, dict) or item.get("kind") not in ("create", "update", "prerequisites"):
                raise ManagerError("manager_operation_invalid", 400)
            if set(item) - {"kind", "key", "fields", "taskId", "after", "afterTaskIds", "rationale"}:
                raise ManagerError("manager_operation_invalid", 400)
            kind = item["kind"]
            fields = _proposal_fields(item.get("fields"), kind, current)
            after, after_ids = _dependencies({"after": item.get("after", []), "afterTaskIds": item.get("afterTaskIds", [])})
            if any(key not in keys for key in after):
                raise ManagerError("manager_plan_order_invalid", 400)
            for task_id in after_ids:
                scoped_task(ctx, current, task_id)
            op = {"id": str(index), "kind": kind, "fields": fields, "after": after, "afterTaskIds": after_ids}
            if "rationale" in item:
                reason = item["rationale"]
                if kind != "create" or not isinstance(reason, str) or len(reason) > 1000:
                    raise ManagerError("manager_operation_invalid", 400)
                op["rationale"] = reason.strip()
            if kind == "create":
                if workflow_id := fields.get("assignedWorkflowId"):
                    op["workflowVersion"] = _workflow_version(ctx, current, workflow_id)
                key = item.get("key", f"task-{index}")
                if not isinstance(key, str) or not key or len(key) > 100 or key in keys:
                    raise ManagerError("manager_key_invalid", 400)
                keys.add(key)
                op["key"] = key
            else:
                task = scoped_task(ctx, current, item.get("taskId", ""))
                op.update(taskId=task["id"], expectedRevision=task_revision(task),
                          before={key: task.get(key) for key in fields}, title=task["title"])
            operations.append(op)
        events = ctx.session_store.get_session_with_events(
            command["sessionId"], ("user.message", "collaboration.round.started", "session.completed"),
        )["events"]
        refs = _discussion_refs(events) if keys else []
        proposal = {
            "id": new_database_id(), "projectId": current["id"], "threadId": command["sessionId"],
            "agentId": command.get("logicalAgentId"), "runId": command.get("runId"),
            **({"source": "mcp", "mcpTokenId": command["mcpTokenId"]} if command.get("mcpTokenId") else {}),
            **({"discussionRefs": refs} if refs else {}),
            "sourceMessageId": next((event["id"] for event in reversed(events)
                                     if event["type"] == "user.message"), None),
            "operations": operations, "state": "pending", "revision": 1, "createdAt": now_iso(),
        }
        # A regenerated proposal for the same turn replaces its previous draft.
        for old in ctx.project_store.manager_proposals(current["id"]):
            if old["state"] == "pending" and command.get("runId") and old["runId"] == command["runId"]:
                ctx.project_store.save_manager_proposal({**old, "state": "superseded", "revision": old["revision"] + 1})
        ctx.project_store.save_manager_proposal(proposal, new=True)
        return proposal


def _selected_operations(
    operations: list[dict[str, Any]], selected: Any,
) -> list[dict[str, Any]]:
    """Keep proposal order so each prerequisite is created before its dependents."""
    if not isinstance(selected, list) or not selected or not all(isinstance(item, str) for item in selected):
        raise ManagerError("manager_selection_invalid", 400)
    ids = set(selected)
    if len(ids) != len(selected):
        raise ManagerError("manager_selection_invalid", 400)
    chosen = [op for op in operations if op["id"] in ids]
    if len(chosen) != len(ids):
        raise ManagerError("manager_selection_invalid", 400)
    return chosen


def _selected_overrides(raw: Any, selected: list[str], error: str) -> dict[str, Any]:
    if not isinstance(raw, dict) or any(key not in selected for key in raw):
        raise ManagerError(error, 400)
    return raw


def _source_discussion(
    ctx: Any, project: dict[str, Any], proposal: dict[str, Any], operations: list[dict[str, Any]], round_id: Any,
) -> dict[str, Any]:
    source = next((ref for ref in proposal.get("discussionRefs", []) if ref["roundId"] == round_id), None)
    if not source or not any(op["kind"] == "create" for op in operations):
        raise ManagerError("manager_discussion_unavailable")
    thread = proposal["threadId"]
    if not ctx.session_store.project_thread_id(thread, project["id"], project["ownerUserId"]):
        raise ManagerError("manager_discussion_unavailable")
    if not ctx.session_store.discussion_messages(thread, source["roundId"]):
        raise ManagerError("manager_discussion_unavailable")
    return {**source, "threadId": thread}


def _update_existing_task(
    ctx: Any, actor: Actor, project: dict[str, Any], task_id: str, fields: dict[str, Any], reader: TaskRequestReader,
) -> dict[str, Any]:
    def reload_task() -> dict[str, Any]:
        return scoped_task(ctx, project, task_id)

    task = reload_task()
    if not fields:
        return task
    return update_task(ctx, actor, task, TaskPatchRequest(
        body=fields, reader=reader, requested_assignee=None, move_project=None,
        reload=reload_task, automation_store=ctx.automation_store,
    ))


def _application_status(fields: dict[str, Any], waiting: bool) -> str:
    if not any(fields.get(key) for key in ASSIGNMENT_FIELDS):
        return "unassigned"
    return "waiting" if waiting else "ready"


def apply_proposal(ctx: Any, actor: Actor, project: dict[str, Any], proposal_id: str,
                   body: dict[str, Any], reader: TaskRequestReader) -> dict[str, Any]:
    key = body.get("idempotencyKey")
    if not isinstance(key, str) or not 1 <= len(key) <= 200:
        raise ManagerError("manager_idempotency_key_required", 400)
    with ctx.registry.dispatch_lock, ctx.project_store.manager_transaction(project["id"]) as current:
        if current["ownerUserId"] != actor["userId"]:
            raise ManagerError("project_forbidden", 403)
        if code := project_work_error(current):
            raise ManagerError(code)
        proposal = ctx.project_store.manager_proposal(current["id"], proposal_id)
        if not proposal:
            raise ManagerError("proposal_not_found", 404)
        if proposal["state"] == "applied" and proposal.get("applicationKey") == key:
            if proposal.get("applicationInput") != body:
                raise ManagerError("manager_idempotency_conflict")
            return proposal["result"]
        if proposal["state"] != "pending" or body.get("expectedRevision", proposal["revision"]) != proposal["revision"]:
            raise ManagerError("manager_proposal_stale")
        selected = body.get("operationIds", [op["id"] for op in proposal["operations"]])
        operations = _selected_operations(proposal["operations"], selected)
        source = None
        if "discussionRoundId" in body:
            source = _source_discussion(ctx, current, proposal, operations, body["discussionRoundId"])
        reviews = _selected_overrides(body.get("workflowReviews", {}), selected, "manager_assignment_invalid")
        edits = _selected_overrides(body.get("fields", {}), selected, "manager_fields_invalid")
        dependencies = _selected_overrides(body.get("dependencies", {}), selected, "manager_prerequisites_invalid")

        task_ids = sorted({op["taskId"] for op in operations if op.get("taskId")})
        with ctx.project_store.manager_transaction(current["id"], task_ids):
            for op in operations:
                if op.get("taskId") and task_revision(scoped_task(ctx, current, op["taskId"])) != op["expectedRevision"]:
                    raise ManagerError("manager_task_stale")
            created: dict[str, str] = {}
            results = []
            applied_operations = []
            for op in operations:
                fields = _proposal_fields(edits.get(op["id"], op["fields"]), op["kind"], current)
                op = _review_assignment(ctx, current, op, fields, reviews)
                if op["id"] in dependencies:
                    after, ids = _dependencies(dependencies[op["id"]])
                    op = {**op, "after": after, "afterTaskIds": ids}
                if any(k not in created for k in op["after"]):
                    raise ManagerError("manager_selected_prerequisite_missing", 400)
                if op["kind"] == "create":
                    task = create_task(ctx, actor, TaskCreateRequest(
                        body={**fields, "projectId": current["id"], "status": "backlog"}, reader=reader,
                        title=fields["title"].strip(), owner=actor["userId"], assignee=actor["userId"], project=current,
                        source_discussion=source, reviewed_workflow_version=op.get("workflowVersion"),
                        project_session_fields=lambda _p: {},
                    ))
                    # Applying a plan remains an owner action. The proposing bot
                    # can follow its work without gaining creator permissions.
                    bot = project_bot_id(current)
                    if bot and proposal.get("agentId") == bot:
                        task = ctx.task_store.append_event(task["id"], subscription(task, bot, "proposed"))
                    created[op["key"]] = task["id"]
                    op = {**op, "taskId": task["id"]}
                else:
                    task = _update_existing_task(ctx, actor, current, op["taskId"], fields, reader)
                prerequisites = op["afterTaskIds"] + [created[key] for key in op["after"]]
                if prerequisites or op["kind"] == "prerequisites" or op["id"] in dependencies:
                    for task_id in op["afterTaskIds"]:
                        scoped_task(ctx, current, task_id)
                    task = ctx.task_store.set_task_prerequisites(task["id"], prerequisites, actor_user_id=actor["userId"])
                if op["kind"] == "create":
                    waiting = prerequisites and ctx.task_store.open_prerequisites_for([task["id"]]).get(task["id"])
                    op["atApplication"] = _application_status(fields, bool(waiting))
                results.append({
                    **{key: value for key, value in task.items() if key not in ("events", "activity")},
                    "revision": task_revision(task),
                    "eventIds": [event["id"] for event in task.get("events", [])[-4:]],
                })
                applied_operations.append({**op, "fields": fields})

            applied = {
                **proposal,
                **({"sourceDiscussion": source} if source else {}),
                "state": "applied", "revision": proposal["revision"] + 1,
                "appliedBy": actor["userId"], "appliedAt": now_iso(), "applicationKey": key,
                "applicationInput": body, "appliedOperationIds": selected, "operations": applied_operations,
            }
            result = {"proposal": applied, "tasks": results}
            ctx.project_store.save_manager_proposal({**applied, "result": result})
            return result
