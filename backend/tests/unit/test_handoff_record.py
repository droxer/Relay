"""The handoff record a thread reads: paths, isolation, and what a run recorded."""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from relay.daemon_registry.node_backend import ServerDaemonNodeBackend
from relay.daemon_registry.registry import DaemonNodeRegistry
from relay.sessions.handoff_record import (
    read_record,
    record_identity,
    record_paths,
)
from store_fixtures import (
    drain_artifact_indexing,
    make_auth_store,
    make_daemon_store,
    make_session_store,
)


def _session(**overrides: Any) -> dict[str, Any]:
    session = {
        "id": "thread-1",
        "agentRuns": [
            {
                "id": "run-2",
                "assignmentId": "a2",
                "logicalAgentId": "agent-x",
                "status": "completed",
                "startedAt": "2026-12-14T10:00:00Z",
            }
        ],
        "artifacts": [],
    }
    session.update(overrides)
    return session


def _artifact(artifact_id: str, path: str, **overrides: Any) -> dict[str, Any]:
    return {
        "id": artifact_id,
        "kind": "workspace_file",
        "agentRunId": "run-1",
        "workspaceRelativePath": path,
        "createdAt": "2026-12-14T09:00:00Z",
        **overrides,
    }


def _read(session: dict[str, Any], content: dict[str, bytes], task: dict[str, Any] | None = None) -> dict[str, Any]:
    return read_record(session, task=task, read_content=lambda artifact_id: content.get(artifact_id))


def test_paths_follow_the_thread_and_the_automation() -> None:
    assert record_identity("thread-1") == ("thread", "thread-1")
    assert record_identity("thread-1", {"sourceRoutineId": "routine-9"}) == (
        "automation",
        "routine-9",
    )
    assert record_paths("thread-1")["notes"] == (
        ".relay/threads/thread-1/HANDOFF.md",
        ".threads/thread-1/HANDOFF.md",
        "threads/thread-1/HANDOFF.md",
    )
    assert record_paths("thread-1", {"sourceRoutineId": "routine-9"})["checkpoint"][0] == (
        ".relay/threads/routine-9/HANDOFF.json"
    )


def test_recorded_snapshot_exposes_validated_claims() -> None:
    session = _session(
        artifacts=[
            _artifact("notes", ".relay/threads/thread-1/HANDOFF.md"),
            _artifact("checkpoint", ".relay/threads/thread-1/HANDOFF.json"),
        ]
    )
    content = {
        "notes": b"# Handoff\nNext: verify the API",
        "checkpoint": json.dumps(
            {
                "assignmentId": "a2",
                "completed": ["API implemented"],
                "pending": ["Failure tests"],
                "blockers": [],
                "nextAction": "Add failure tests",
            }
        ).encode(),
    }
    record = _read(session, content)
    assert record["scope"] == "thread"
    assert record["recordsId"] == "thread-1"
    assert record["notes"]["status"] == "recorded"
    assert record["notes"]["content"].startswith("# Handoff")
    assert record["notes"]["sha256"]
    assert record["checkpoint"]["status"] == "recorded"
    assert record["checkpoint"]["claims"]["nextAction"] == "Add failure tests"
    assert record["latestRun"]["id"] == "run-2"


def test_checkpoint_written_for_another_assignment_is_stale_without_claims() -> None:
    session = _session(
        artifacts=[
            _artifact("notes", ".relay/threads/thread-1/HANDOFF.md"),
            _artifact("checkpoint", ".relay/threads/thread-1/HANDOFF.json"),
        ]
    )
    content = {
        "notes": b"# Handoff",
        "checkpoint": json.dumps({"assignmentId": "a1", "completed": ["Earlier work"]}).encode(),
    }
    record = _read(session, content)
    assert record["checkpoint"]["status"] == "stale"
    assert record["checkpoint"]["claims"] is None
    # The bytes stay readable; only the claims are withheld.
    assert "Earlier work" in record["checkpoint"]["content"]


def test_invalid_checkpoint_and_unreadable_notes_are_named_not_guessed() -> None:
    session = _session(
        artifacts=[
            _artifact("notes", ".relay/threads/thread-1/HANDOFF.md"),
            _artifact("checkpoint", ".relay/threads/thread-1/HANDOFF.json"),
        ]
    )
    record = _read(session, {"notes": b"# Handoff", "checkpoint": b"{not json"})
    assert record["checkpoint"]["status"] == "invalid"
    assert record["notes"]["status"] == "recorded"

    # An indexed record with no persisted bytes is known to exist, not read.
    unread = _read(session, {})
    assert unread["notes"]["status"] == "unavailable"
    assert unread["notes"]["content"] is None
    assert unread["checkpoint"]["status"] == "unavailable"


def test_missing_record_and_other_threads_records_are_never_mixed() -> None:
    session = _session(
        artifacts=[
            _artifact("theirs", ".relay/threads/other-thread/HANDOFF.md"),
            _artifact("theirs-json", ".relay/threads/other-thread/HANDOFF.json"),
            _artifact("not-relative", "HANDOFF.md"),
        ]
    )
    record = _read(session, {"theirs": b"# theirs", "theirs-json": b"{}"})
    assert record["notes"]["status"] == "missing"
    assert record["checkpoint"]["status"] == "missing"
    assert record["notes"]["content"] is None


def test_automation_scope_reads_the_shared_record_only() -> None:
    session = _session(
        artifacts=[
            _artifact("own", ".relay/threads/thread-1/HANDOFF.md"),
            _artifact("shared", ".relay/threads/routine-9/HANDOFF.md"),
        ]
    )
    record = _read(session, {"own": b"# own", "shared": b"# shared"}, {"sourceRoutineId": "routine-9"})
    assert record["scope"] == "automation"
    assert record["recordsId"] == "routine-9"
    assert record["notes"]["path"] == ".relay/threads/routine-9/HANDOFF.md"
    assert record["notes"]["content"] == "# shared"


def test_newest_record_wins_and_long_content_is_marked_truncated() -> None:
    session = _session(
        artifacts=[
            _artifact("old", ".relay/threads/thread-1/HANDOFF.md", createdAt="2026-12-14T08:00:00Z"),
            _artifact("new", ".relay/threads/thread-1/HANDOFF.md", createdAt="2026-12-14T09:30:00Z"),
        ]
    )
    record = _read(session, {"old": b"old", "new": b"x" * (40 * 1024)})
    assert record["notes"]["artifactId"] == "new"
    assert record["notes"]["truncated"] is True
    assert len(record["notes"]["content"]) == 32 * 1024


def test_reported_run_artifacts_are_read_from_the_store() -> None:
    """End to end through the registry: what a run reports becomes the record."""

    async def flow() -> None:
        with TemporaryDirectory() as root:
            workspace = Path(root) / "workspace"
            workspace.mkdir()
            session_store = make_session_store(root)
            registry = DaemonNodeRegistry(session_store, make_daemon_store(root))
            registry.register(
                {
                    "sandboxId": "sbx_alice",
                    "userId": make_auth_store(root).ensure_user("alice")["id"],
                    "token": "node_token",
                    "workspacePath": str(workspace),
                    "protocolVersion": 1,
                    "supportedAgents": ["codex"],
                    "capabilities": ["workspace-scope", "thread-workspaces", "generated-files"],
                    "status": "ready",
                },
                "ui_token",
            )
            session = await ServerDaemonNodeBackend(registry).run(
                "sbx_alice", {"taskGoal": "keep a record", "assignments": [{"agent": "codex"}]}
            )
            [command] = registry.take_commands("sbx_alice", "node_token")
            checkpoint = json.dumps(
                {"assignmentId": command["assignmentId"], "pending": ["Ship it"]}
            ).encode()
            registry.handle_event(
                "sbx_alice",
                {
                    "type": "run.completed",
                    "commandId": command["id"],
                    "sessionId": command["sessionId"],
                    "runId": command["runId"],
                    "agent": "codex",
                    "exitCode": 0,
                    "agentLog": "done",
                    "generatedFiles": [
                        {
                            "relativePath": f".relay/threads/{session['id']}/HANDOFF.md",
                            "contentBase64": base64.b64encode(b"# Handoff").decode("ascii"),
                        },
                        {
                            "relativePath": f".relay/threads/{session['id']}/HANDOFF.json",
                            "contentBase64": base64.b64encode(checkpoint).decode("ascii"),
                        },
                    ],
                },
                "node_token",
            )
            drain_artifact_indexing(session_store)

            header = session_store.get_session_header(session["id"])
            record = read_record(
                header,
                task=None,
                read_content=lambda artifact_id: session_store.read_artifact_content(
                    session["id"], artifact_id
                ),
            )
            assert record["notes"]["status"] == "recorded"
            assert record["notes"]["content"] == "# Handoff"
            assert record["checkpoint"]["status"] == "recorded"
            assert record["checkpoint"]["claims"]["pending"] == ["Ship it"]

    asyncio.run(flow())
