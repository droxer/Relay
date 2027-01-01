from copy import deepcopy
import tracemalloc

from sqlalchemy import event

from relay.persistence.events import relay_event
from relay.sessions.handoff_context import capture_handoff_context
from store_fixtures import make_session_store


class NoArtifacts:
    def read_artifact(self, *_):
        raise FileNotFoundError


def test_context_uses_event_order_and_preserves_logical_identity_and_notes():
    session = {
        "id": "ses_1",
        "taskGoal": "original",
        "workspaceLayout": "thread",
        "events": [
            {
                "id": "e1",
                "type": "user.message",
                "text": "latest objective",
                "timestamp": "2030",
            },
            {
                "id": "e2",
                "type": "human.decision",
                "decision": {
                    "kind": "handoff",
                    "targetAgentId": "builder",
                    "note": "preserve compatibility",
                },
            },
            {"id": "e3", "type": "agent.completed", "runId": "r1", "timestamp": "2020"},
        ],
        "agentRuns": [
            {
                "id": "r1",
                "agent": "codex",
                "logicalAgentId": "builder",
                "status": "completed",
                "agentLog": "● implemented",
            }
        ],
    }
    result = capture_handoff_context(
        session,
        {"assignmentId": "a2", "agentId": "reviewer", "executorKind": "codex"},
        "verify",
        NoArtifacts(),
    )
    assert result["objective"] == "latest objective"
    assert result["sourceEventId"] == "e3"
    assert result["sourceEventCount"] == 3
    assert result["sourceRunId"] == "r1"
    assert "builder" in result["priorContext"]
    assert "preserve compatibility" not in result["priorContext"]
    assert "implemented" in result["priorContext"]
    saved = deepcopy(result)
    session["agentRuns"][0]["agentLog"] = "● changed"
    assert result == saved


def test_context_is_bounded_and_retains_active_instruction_and_latest_result():
    session = {
        "id": "s",
        "taskGoal": "goal",
        "events": [],
        "agentRuns": [
            {
                "id": "r",
                "agent": "codex",
                "status": "failed",
                "agentLog": "● " + "x" * 50000 + "LATEST",
            },
        ],
    }
    context = capture_handoff_context(
        session,
        {"assignmentId": "a", "agentId": "b", "executorKind": "codex"},
        "note" * 1000,
        NoArtifacts(),
    )
    assert sum(len(context[k]) for k in ("objective", "note", "priorContext")) <= 24000
    assert context["truncated"]
    assert "LATEST" in context["priorContext"]
    assert context["note"].startswith("note")
    assert context["runIds"] == ["r"]


def test_later_historical_notes_cannot_evict_the_latest_result():
    session = {
        "id": "s",
        "taskGoal": "goal",
        "events": [
            {"type": "agent.completed", "runId": "r"},
            {
                "type": "human.decision",
                "decision": {"kind": "handoff", "note": "history" * 10000},
            },
        ],
        "agentRuns": [
            {
                "id": "r",
                "agent": "codex",
                "logicalAgentId": "builder",
                "status": "completed",
                "agentLog": "● LATEST VERIFIED RESULT",
            }
        ],
    }
    context = capture_handoff_context(
        session,
        {"assignmentId": "a", "agentId": "reviewer", "executorKind": "codex"},
        "check",
        NoArtifacts(),
    )
    assert "LATEST VERIFIED RESULT" in context["priorContext"]
    assert "builder" in context["priorContext"]
    assert not context["truncated"]
    assert sum(len(context[k]) for k in ("objective", "note", "priorContext")) <= 24000


def test_many_large_reports_keep_a_bounded_history_and_the_latest_result():
    body = "x" * (128 * 1024)
    runs = [
        {"id": f"r{index}", "agent": "codex", "status": "completed",
         "agentLog": f"● {body} result-{index}" if index not in (1, 90) else ""}
        for index in range(96)
    ]
    events = [{"type": "agent.completed", "runId": run["id"]} for run in runs]
    events.extend({
        "type": "human.decision",
        "decision": {"kind": "handoff", "note": f"later note-{index}"},
    } for index in range(40))
    session = {"id": "s", "taskGoal": "goal", "events": events, "agentRuns": runs}

    tracemalloc.start()
    try:
        context = capture_handoff_context(
            session, {"assignmentId": "a", "executorKind": "codex"}, None, NoArtifacts(),
        )
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    history = context["priorContext"]
    assert context["sourceRunId"] == "r95"
    assert context["missingRunIds"] == []
    assert context["runIds"] == [f"r{index}" for index in range(72, 96)]
    assert "later note-" not in history
    assert "result-95" in history
    assert "result-94" not in history
    assert context["receipt"]["source"]["runId"] == "r95"
    assert context["truncated"]
    assert peak < 3 * 1024 * 1024


def test_handoff_fetches_only_latest_report_batch_at_the_captured_boundary(tmp_path):
    store = make_session_store(tmp_path)
    thread = store.create_session({"taskGoal": "Verify the draft", "workspacePath": "/workspace"})
    thread_id = thread["id"]
    for index in range(18):
        run = {"runId": f"report-{index}", "agent": "codex"}
        store.append_event(thread_id, relay_event("agent.started", thread_id, run), hydrate_events=False)
        store.append_event(thread_id, relay_event("agent.completed", thread_id, {
            **run, "status": "completed", "exitCode": 0, "agentLog": "● " + "x" * 40000 + f" verified-{index}",
        }), hydrate_events=False)
    boundary = relay_event("agent.output", thread_id, {
        "runId": "report-17", "stream": "stdout", "sequence": 0, "text": "Late terminal output.",
    })
    store.append_event(thread_id, boundary, hydrate_events=False)
    target = {"assignmentId": "next", "executorKind": "codex"}
    expected = capture_handoff_context(store.get_session(thread_id), target, None, store)
    appended = False
    batches = []

    def observe(_conn, _cursor, statement, parameters, _context, _many):
        nonlocal appended
        if "FROM session_events" not in statement or "agent.completed" not in str(parameters):
            return
        if statement.startswith("SELECT session_events.sequence,"):
            batches.append(statement)
        elif not appended and statement.startswith("SELECT"):
            appended = True
            store.append_event(thread_id, relay_event("user.message", thread_id, {
                "text": "A newer objective belongs to the next read.",
            }), hydrate_events=False)

    event.listen(store.engine, "before_cursor_execute", observe)
    try:
        actual = capture_handoff_context(store.get_session_for_handoff(thread_id), target, None, store)
    finally:
        event.remove(store.engine, "before_cursor_execute", observe)
    assert appended
    assert actual == expected
    assert actual["sourceEventId"] == boundary["id"]
    assert store.get_session(thread_id)["eventCount"] == actual["sourceEventCount"] + 1
    assert len(batches) == 1


def test_handoff_bounds_user_history_without_clipping_the_current_instruction():
    events = [{"type": "user.message", "text": f"request-{n}"} for n in range(30)]
    request = "a" * 7000
    instruction = "b" * 5000
    events.append({"type": "user.message", "text": request})
    context = capture_handoff_context(
        {"id": "s", "taskGoal": "goal", "events": events},
        {"assignmentId": "next", "executorKind": "codex"}, instruction, NoArtifacts(),
    )
    assert context["objective"] == request
    assert context["note"] == instruction
    assert context["truncated"]
    assert "request-0" not in context["priorContext"]
    assert "request-29" in context["priorContext"]
    assert request not in context["priorContext"]
    assert sum(len(context[k]) for k in ("objective", "note", "priorContext")) <= 24000
