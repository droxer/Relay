"""The registry's hot paths read headers and indexed rows, never a replayed thread.

A thread's event log can hold thousands of streamed output rows; the daemon
poll, the reaper pass, and the terminal-event handler must not replay it for
decisions that only need snapshot fields.
"""

from __future__ import annotations

import asyncio
import base64
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from sqlalchemy import event

from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.sessions.controller import SessionController
from store_fixtures import drain_artifact_indexing, make_auth_store, make_daemon_store, make_session_store


def _register(registry: DaemonNodeRegistry, workspace: str, user_id: str) -> None:
    registry.register(
        {
            "sandboxId": "sbx_alice",
            "userId": user_id,
            "token": "node_token",
            "workspacePath": workspace,
            "protocolVersion": 1,
            "supportedAgents": ["codex"],
            "capabilities": ["workspace-scope", "thread-workspaces", "generated-files"],
            "status": "ready",
        },
        "ui_token",
    )


def _count_calls(monkeypatch: Any, store: Any, name: str) -> list[str]:
    calls: list[str] = []
    original = getattr(store, name)

    def counted(*args: Any, **kwargs: Any) -> Any:
        calls.append(name)
        return original(*args, **kwargs)

    monkeypatch.setattr(store, name, counted)
    return calls


async def _started_run(root: str) -> tuple[DaemonNodeRegistry, Any, dict[str, Any], dict[str, Any]]:
    workspace = Path(root) / "workspace"
    workspace.mkdir()
    session_store = make_session_store(root)
    registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
    _register(registry, str(workspace), make_auth_store(root).ensure_user("alice")["id"])
    session = await ServerDaemonNodeBackend(registry).run(
        "sbx_alice", {"taskGoal": "produce a file", "assignments": [{"agent": "codex"}]}
    )
    [command] = registry.take_commands("sbx_alice", "node_token")
    return registry, session_store, session, command


def _completed(command: dict[str, Any], files: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "type": "run.completed",
        "commandId": command["id"],
        "sessionId": command["sessionId"],
        "runId": command["runId"],
        "agent": "codex",
        "exitCode": 0,
        "agentLog": "done",
        "generatedFiles": files,
    }


def _file(path: str, content: bytes) -> dict[str, Any]:
    return {"relativePath": path, "contentBase64": base64.b64encode(content).decode("ascii")}


def test_reaper_reads_thread_status_without_loading_its_snapshot(monkeypatch: Any) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry, session_store, session, command = await _started_run(root)
            full_reads = _count_calls(monkeypatch, session_store, "get_session")
            header_reads = _count_calls(monkeypatch, session_store, "get_session_header")
            selected = []

            def capture(_conn, _cursor, statement, _params, context, _many):
                if statement.startswith("SELECT") and "FROM sessions" in statement:
                    selected.extend(context.compiled.statement.selected_columns)

            event.listen(session_store.engine, "before_cursor_execute", capture)
            try:
                registry.reap_stale_runs(force=True)
            finally:
                event.remove(session_store.engine, "before_cursor_execute", capture)

            assert registry.daemon_store.get_command(command["id"])["status"] == "dispatched"
            assert registry.daemon_store.active_run_request_for_session_any_node(session["id"])["status"] == "running"
            assert full_reads == []
            assert header_reads == []
            assert any(column is session_store.sessions.c.status for column in selected)
            assert all(column is not session_store.sessions.c.snapshot for column in selected)

    asyncio.run(run_flow())


def test_reaper_keeps_the_failed_thread_outcome_and_waits_for_daemon_exit(monkeypatch: Any) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry, session_store, session, command = await _started_run(root)
            reason = "执行失败：runtime capacity changed"
            SessionController(session_store).fail_session(session["id"], reason, hydrate=False)
            settled = []
            settle = registry._settle_request_for_terminal_session

            def observe(request, thread):
                settled.append(thread)
                settle(request, thread)

            monkeypatch.setattr(registry, "_settle_request_for_terminal_session", observe)
            registry.reap_stale_runs(force=True)

            [thread] = settled
            assert thread["status"] == "failed"
            assert thread["finalOutcome"] == reason
            assert registry.daemon_store.get_command(command["id"])["status"] == "dispatched"
            assert registry.daemon_store.active_run_request_for_session_any_node(session["id"])

    asyncio.run(run_flow())


def test_workspace_blocker_check_reads_headers_only(monkeypatch: Any) -> None:
    with TemporaryDirectory() as root:
        session_store = make_session_store(root)
        registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
        shared = {"workspacePath": "/w", "ownerUserId": "alice", "computerId": "c1",
                  "workspaceLayout": "task", "workspaceSubpath": "tasks/t1", "taskGoal": "a"}
        first = session_store.create_session(shared)
        second = session_store.create_session({**shared, "taskGoal": "b"})
        other = session_store.create_session({**shared, "ownerUserId": "bob"})
        full_reads = _count_calls(monkeypatch, session_store, "get_session")

        assert registry._blocker_shares_workspace(first["id"], second["id"]) is True
        assert registry._blocker_shares_workspace(other["id"], second["id"]) is False
        assert registry._blocker_shares_workspace("missing", second["id"]) is False
        assert full_reads == []


def test_streamed_output_append_never_replays_the_thread(monkeypatch: Any) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry, session_store, session, command = await _started_run(root)
            full_reads = _count_calls(monkeypatch, session_store, "get_session")
            for sequence in range(3):
                registry.handle_event(
                    "sbx_alice",
                    {
                        "type": "run.output", "commandId": command["id"],
                        "sessionId": command["sessionId"], "runId": command["runId"],
                        "agent": "codex", "stream": "stdout", "text": str(sequence),
                        "sequence": sequence,
                    },
                    "node_token",
                )
            assert full_reads == []
            texts = [e["text"] for e in session_store.get_session(session["id"])["events"]
                     if e.get("type") == "agent.output"]
            assert texts == ["0", "1", "2"]

    asyncio.run(run_flow())


def test_completion_enqueues_generated_files_without_inline_indexing(monkeypatch: Any) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry, session_store, session, command = await _started_run(root)
            indexed: list[Any] = []
            original_index = session_store.index_workspace_artifact
            monkeypatch.setattr(
                session_store,
                "index_workspace_artifact",
                lambda *args, **kwargs: indexed.append(args) or original_index(*args, **kwargs),
            )
            event = _completed(command, [_file("a.md", b"# a"), _file("b.md", b"# b")])

            registry.handle_event("sbx_alice", event, "node_token")

            # The completion handler enqueues, never indexing inline, so the
            # request path does no per-file work under any lock.
            assert indexed == []
            assert session_store.artifact_index_status(session["id"])["pending"] == 1

            drain_artifact_indexing(session_store)
            updated = session_store.get_session(session["id"])
            assert updated["status"] == "completed"
            assert sorted(a["workspaceRelativePath"] for a in updated["artifacts"]
                          if a["kind"] == "workspace_file") == ["a.md", "b.md"]

            # A replayed terminal event settles without enqueueing a second copy.
            registry.handle_event("sbx_alice", {**event, "replayed": True}, "node_token")
            assert session_store.artifact_index_status(session["id"])["pending"] == 0
            again = session_store.get_session(session["id"])
            assert len([a for a in again["artifacts"] if a["kind"] == "workspace_file"]) == 2

    asyncio.run(run_flow())


def test_completion_retry_after_indexing_failure_does_not_duplicate_artifacts(monkeypatch: Any) -> None:
    async def run_flow() -> None:
        with TemporaryDirectory() as root:
            registry, session_store, session, command = await _started_run(root)
            original_index = session_store.index_workspace_artifacts
            failures = {"left": 1}

            def flaky_index(*args: Any, **kwargs: Any) -> Any:
                result = original_index(*args, **kwargs)
                if failures["left"]:
                    failures["left"] -= 1
                    raise RuntimeError("blob store hiccup")
                return result

            monkeypatch.setattr(session_store, "index_workspace_artifacts", flaky_index)
            event = _completed(command, [_file("a.md", b"# a"), _file("b.md", b"# b")])
            registry.handle_event("sbx_alice", event, "node_token")

            # The first drain fails on the transient error and requeues; the
            # next drain indexes both files exactly once.
            from relay.execution.artifact_indexing import ArtifactIndexWorker

            worker = ArtifactIndexWorker(session_store)
            assert worker.tick() == 1
            assert session_store.artifact_index_status(session["id"])["pending"] == 1
            assert worker.tick() == 1
            monkeypatch.setattr(session_store, "index_workspace_artifacts", original_index)

            updated = session_store.get_session(session["id"])
            paths = sorted(a["workspaceRelativePath"] for a in updated["artifacts"]
                           if a["kind"] == "workspace_file")
            assert paths == ["a.md", "b.md"]
            assert session_store.artifact_index_status(session["id"])["indexed"] == 1

    asyncio.run(run_flow())
