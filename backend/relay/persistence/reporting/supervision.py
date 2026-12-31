"""Project the supervised Task event stream into a bounded, durable bot inbox."""
import time
from typing import Any

from sqlalchemy import ColumnElement, Text, cast, delete, func, insert, literal, select, update

from ...core.project_roles import private_bot, project_bot_id
from ...core.run_request_ids import idempotent_run_request_id
from ..engine import store_transaction
from ..events import relay_task_event
from ..tables.daemon import active_run_request, run_requests
from ..tables.projects import projects
from ..tables.reports import supervision

CHECK_SECONDS = 900
WATCH = {"assigned", "queued", "running"}


def subscription(task: dict[str, Any], bot: str, reason: str) -> dict[str, Any]:
    return relay_task_event("task.supervision_started", task["id"], {
        "botAgentId": bot, "projectId": task["projectId"], "reason": reason,
    })


def _starts_tracking(task: dict[str, Any], events: list[dict[str, Any]]) -> bool:
    """Catch direct closeouts and already running work without subscribing idle Backlog Tasks."""
    if any(e["type"] in ("task.deleted", "task.project_set", "task.supervision_started") for e in events):
        return False
    for event in events:
        if (event["type"] == "task.dispatch_outcome" and task["status"] in ("assigned", "queued")
                and event["outcome"]["state"] == "queued"):
            return True
        if event["type"] != "task.status" or event["status"] == task["status"]:
            continue
        if event["status"] in ("running", "review", "done", "failed", "waiting_for_human"):
            return True
        if event["status"] == "blocked" and (event.get("attention") or {}).get("source") in ("dispatch", "execution"):
            return True
    return False


def admission(conn: Any, task: dict[str, Any], events: list[dict[str, Any]], *, creating: bool = False) -> list[dict[str, Any]]:
    """Subscribe private Project work without attributing its creation or start to the bot."""
    if not task.get("projectId") or task.get("isRoutine") or task.get("sourceRoutineId") or task.get("deletedAt"):
        return events
    claimed = events[0]["type"] == "task.execution.claimed"
    reason = "project"
    expected = None
    if creating:
        expected = task.get("createdByAgentId")
        if not expected:
            return events
        reason = "created"
    elif claimed and (pending := task.get("supervisionRequest")):
        # A deferred bot start still requires its exact dispatch claim.
        if (pending["claimId"] != (task.get("dispatchClaim") or {}).get("id")
                or events[0]["requestId"] != idempotent_run_request_id(pending["claimId"])):
            return events
        expected = pending["botAgentId"]
        reason = "started"
    elif not claimed and (task.get("supervision") or not _starts_tracking(task, events)):
        return events
    project = conn.scalar(select(projects.c.snapshot).where(projects.c.id == task["projectId"]))
    if (not project or project.get("ownerUserId") != task.get("ownerUserId")
            or project.get("archivedAt") or not project.get("enabled", True)):
        return events
    bot = project_bot_id(project)
    if not bot or (expected and bot != expected):
        return events
    if reason == "project" and (not private_bot(project, bot) or current(conn, task, project)):
        return events
    return [*events, subscription(task, bot, reason)]


def apply_subscription(task: dict[str, Any], event: dict[str, Any]) -> None:
    task.pop("supervisionRequest", None)
    task["supervision"] = {key: event[key] for key in ("id", "botAgentId", "projectId", "reason")}


def apply_request(task: dict[str, Any], event: dict[str, Any]) -> None:
    task["supervisionRequest"] = {"claimId": event["claimId"], "botAgentId": event["botAgentId"]}


def apply_progress(task: dict[str, Any], event: dict[str, Any]) -> None:
    task["milestone"] = {key: event[key] for key in ("agentId", "summary", "revision", "timestamp", "key")}
    if event.get("signal"):
        task["milestone"]["signal"] = event["signal"]


def checkpoint(conn: Any, before: dict[str, Any], task: dict[str, Any], events: list[dict[str, Any]], seq: int) -> None:
    sub = task.get("supervision")
    key = supervision.c.task == task["id"]
    if not sub or task.get("deletedAt") or sub["projectId"] != task.get("projectId"):
        if before.get("supervision"):
            conn.execute(delete(supervision).where(key))
        return
    new = sub != before.get("supervision")
    types = {e["type"] for e in events}
    status = task["status"]
    changed = before.get("status") != status or before.get("waitingRequest") != task.get("waitingRequest")
    if not new and not changed and (status not in WATCH or not types.intersection({
        "task.progress", "task.progress_requested", "task.round", "task.execution.claimed",
    })):
        return
    # The execution-start receipt may follow an Agent's first MCP call.
    # Do not discard a newer milestone or an outstanding question.
    if not new and status == "running" and before.get("status") == "assigned" and "task.execution.claimed" not in types:
        active = conn.scalar(select(supervision.c.phase).where(key, supervision.c.subscription == sub["id"]))
        if active in ("milestone", "awaiting_progress"):
            return
    phase = status
    question = None
    if not changed and "task.progress_requested" in types:
        phase = "awaiting_progress"
        question = next(e["question"] for e in events if e["type"] == "task.progress_requested")
    elif not changed and "task.progress" in types:
        phase = "milestone"
    elif not changed and "task.round" in types:
        phase = "round"
    elif "task.execution.claimed" in types:
        phase = "reserved"
    # A result and its final status can arrive in separate commits. A new
    # checkpoint supersedes pending progress before a worker can publish it.
    delay = 60 if phase in ("milestone", "round") else CHECK_SECONDS
    if phase == "milestone" and (task.get("milestone") or {}).get("signal"):
        delay = 0
    deadline = time.time() + delay if status in WATCH else None
    if status in ("done", "blocked", "waiting_for_human", "review", "failed"):
        deadline = time.time()
    fields = dict(sequence=seq, revision=(task.get("executionOwner") or {}).get("revision", 0),
                  phase=phase, question=question, advice=None,
                  due=deadline)
    if new:
        conn.execute(delete(supervision).where(key))
        conn.execute(insert(supervision).values(task=task["id"], project=task["projectId"],
                     owner=task["ownerUserId"], bot=sub["botAgentId"], subscription=sub["id"], **fields))
    else:
        conn.execute(update(supervision).where(key, supervision.c.subscription == sub["id"],
                                               supervision.c.sequence < seq).values(**fields))


def current(conn: Any, task: dict[str, Any], project: dict[str, Any], *, lock: bool = False) -> dict[str, Any] | None:
    sub = task.get("supervision")
    if (not sub or task.get("deletedAt") or project.get("archivedAt") or not project.get("enabled", True)
            or project.get("ownerUserId") != task.get("ownerUserId") or project["id"] != task.get("projectId")
            or project_bot_id(project) != sub["botAgentId"]):
        return None
    query = select(supervision).where(
        supervision.c.task == task["id"], supervision.c.subscription == sub["id"],
        supervision.c.bot == sub["botAgentId"], supervision.c.owner == task["ownerUserId"],
        supervision.c.project == project["id"],
        supervision.c.revision == (task.get("executionOwner") or {}).get("revision", 0),
    )
    row = conn.execute(query.with_for_update() if lock else query).mappings().first()
    return dict(row) if row else None


def record_phase(engine: Any, task: dict[str, Any]) -> str | None:
    """Return only the checkpoint and whether the Bot is answering in this execution."""
    sub = task["supervision"]
    owner = task.get("executionOwner") or {}
    watch = supervision.c
    run = run_requests.c
    with store_transaction(engine) as conn:
        # Extract only the current Agent ID, never the command, logs or request state.
        speaker: ColumnElement[str]
        if conn.dialect.name == "postgresql":
            speaker = run.assignments.op("->")(run.current_index).op("->>", return_type=Text())(literal("agentId"))
        else:
            path = literal("$[") + cast(run.current_index, Text) + literal("].agentId")
            speaker = func.json_extract(run.assignments, path)
        advising = select(run.id).where(
            run.task_id == task["id"], run.id == owner.get("requestId"), active_run_request,
            run.current_index >= 0, speaker == sub["botAgentId"],
        ).exists()
        row = conn.execute(select(watch.phase, advising).where(
            watch.task == task["id"], watch.project == task["projectId"], watch.bot == sub["botAgentId"],
            watch.owner == task["ownerUserId"], watch.subscription == sub["id"],
            watch.revision == owner.get("revision", 0),
        )).first()
    if not row:
        return None
    return "consulting" if row[1] else row[0]


def summaries(engine: Any, project: dict[str, Any], tasks: list[dict[str, Any]]) -> dict[str, Any]:
    """Batch the bounded Project overview. Historical subscriptions grant no authority."""
    bot = project_bot_id(project)
    if not bot or project.get("archivedAt") or not project.get("enabled", True):
        return {}
    candidates = {t["id"]: t for t in tasks if t.get("supervision")}
    if not candidates:
        return {}
    with store_transaction(engine) as conn:
        rows = conn.execute(select(supervision).where(
            supervision.c.task.in_(candidates), supervision.c.project == project["id"],
            supervision.c.bot == bot, supervision.c.owner == project["ownerUserId"],
        )).mappings()
        return {row["task"]: {"supervision": {
            **{key: row[key] for key in ("phase", "sequence", "revision", "question", "advice")},
            "milestone": (candidates[row["task"]].get("milestone") or {}).get("summary"),
        }} for row in rows if row["subscription"] == candidates[row["task"]]["supervision"]["id"]}
