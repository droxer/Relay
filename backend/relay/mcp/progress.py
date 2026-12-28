"""A milestone can only come from the Task's live command and current generation."""
from typing import Any

from jsonschema import ValidationError, validate

from ..automations.reporting import clean
from ..persistence.engine import store_transaction
from ..persistence.events import relay_task_event
from ..persistence.reporting.supervision import current
from ..tasks.execution import request_execution_owner
from .access import active_command, scoped_project
from .catalog import PROGRESS_INPUT
from .errors import McpError


def progress_available(ctx: Any, grant: dict[str, Any], project: dict[str, Any]) -> bool:
    command_id = grant.get("commandId")
    if not command_id or not grant.get("agentId"):
        return False
    run = ctx.daemon_store.run_request_for_command(command_id)
    if not run or not run.get("taskId") or run.get("currentCommandId") != command_id or run.get("status") != "running":
        return False
    try:
        with store_transaction(ctx.task_store.engine) as conn:
            task = ctx.task_store.get_task_record(run["taskId"])
            return (task["status"] in ("assigned", "running") and request_execution_owner(run) == task.get("executionOwner")
                    and current(conn, task, project) is not None)
    except KeyError:
        return False


def progress(ctx: Any, grant: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    try:
        validate(args, PROGRESS_INPUT)
    except ValidationError as error:
        raise McpError(400, "Invalid milestone.") from error
    summary = clean(args.get("summary"), 500)
    if "summary" in args and not summary:
        raise McpError(400, "Use a short plain-text milestone without credentials or links.")
    project_id = grant.get("workspaceProjectId")
    command_id = grant.get("commandId")
    if not project_id or not command_id or not grant.get("agentId"):
        raise McpError(403, "Active Project Task required.")
    with (ctx.registry.dispatch_lock, ctx.project_store.manager_transaction(project_id),
          store_transaction(ctx.task_store.engine) as conn):
        project = scoped_project(ctx, grant, project_id)
        command = active_command(ctx, command_id)
        run = ctx.daemon_store.run_request_for_command(command_id)
        if (not run or not run.get("taskId") or run.get("currentCommandId") != command_id
                or command.get("logicalAgentId") != grant["agentId"]):
            raise McpError(403, "Active Project Task required.")
        owner = request_execution_owner(run)
        with ctx.task_store.task_write_scope(run["taskId"]) as task:
            watch = current(conn, task, project, lock=True)
            if (not watch or owner != task.get("executionOwner") or task["status"] not in ("assigned", "running")
                    or run.get("status") != "running"):
                raise McpError(409, "Task is not actively supervised.")
            if not summary:
                return {"taskId": task["id"], "question": watch["question"], "phase": watch["phase"],
                        "revision": watch["revision"], "sequence": watch["sequence"]}
            key = f'{command["runId"]}:{args["milestoneId"]}'
            milestones = [e for e in task["events"] if e["type"] == "task.progress" and e["revision"] == owner["revision"]]
            for event in milestones:
                if event["key"] == key:
                    if event["summary"] != summary or event.get("questionSequence") != args.get("questionSequence"):
                        raise McpError(409, "Milestone ID already used.")
                    return {"recorded": True, "duplicate": True}
            if args.get("questionSequence") != (watch["sequence"] if watch["question"] else None):
                raise McpError(409, "Read the latest question and include its sequence as questionSequence when answering.")
            if len(milestones) >= 50:
                raise McpError(409, "Milestone limit reached for this execution.")
            active_command(ctx, command_id)
            ctx.task_store.append_event(task["id"], relay_task_event("task.progress", task["id"], {
                "agentId": grant["agentId"], "summary": summary, "revision": owner["revision"], "key": key,
                "recipientId": watch["bot"], "subscriptionId": watch["subscription"],
                **({"question": watch["question"], "questionSequence": watch["sequence"]} if watch["question"] else {}),
            }), execution_owner=owner)
            return {"recorded": True, "duplicate": False, "question": watch["question"]}
