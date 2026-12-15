"""A turn owns its suggestions even after a successor or failed exit."""
import asyncio
from copy import deepcopy

import pytest

from relay.persistence.session.reducer import apply_session_event, materialize_events
from test_next_steps import _complete, _registry, _thread_run


@pytest.mark.parametrize("exit_code", [0, 1])
def test_turn_suggestions_survive_later_activity_and_replay(tmp_path, exit_code):
    async def flow():
        sessions, _, registry = _registry(str(tmp_path))
        command = await _thread_run(registry)
        _complete(registry, command, exitCode=exit_code,
                  nextSteps=["  Inspect  the result ", 3, "Inspect the result", "x" * 200])
        session = sessions.get_session(command["sessionId"])
        suggestions = ["Inspect the result", "x" * 160]
        assert session["agentRuns"][0]["nextSteps"] == suggestions
        assert materialize_events(session["events"])["agentRuns"] == session["agentRuns"]
        before = deepcopy(session)
        updated = apply_session_event(dict(session), {
            "type": "agent.started", "timestamp": "later", "runId": "successor", "agent": "codex",
        }, retain_event=False)
        assert updated["agentRuns"][0]["nextSteps"] == suggestions
        assert "nextSteps" not in updated
        assert session == before
    asyncio.run(flow())


def test_question_keeps_turn_suggestions_without_overriding_answer_options(tmp_path):
    async def flow():
        sessions, tasks, registry = _registry(str(tmp_path))
        task = tasks.create_task({"title": "Deploy"})
        command = await _thread_run(registry, taskId=task["id"])
        registry.handle_event("sbx_alice", {
            "type": "run.executing", "commandId": command["id"], "leaseId": command.get("leaseId"),
            "sessionId": command["sessionId"], "runId": command["runId"], "agent": "codex",
        }, "node_token")
        _complete(registry, command,
                  roundResult={"status": "blocked", "note": "Which region?", "options": ["eu", "us"]},
                  nextSteps=["Review the rollout plan"])
        session = sessions.get_session(command["sessionId"])
        assert session["inputOptions"] == ["eu", "us"]
        assert "nextSteps" not in session
        assert session["agentRuns"][0]["nextSteps"] == ["Review the rollout plan"]
    asyncio.run(flow())
