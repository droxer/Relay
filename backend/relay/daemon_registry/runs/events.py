"""Ingesting daemon run events and buffering streamed output.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.
"""

from __future__ import annotations

import time
from functools import partial
from collections.abc import Callable
from typing import TYPE_CHECKING, Any
from loguru import logger
from ...core.daemon_records import EXIT_UNCONFIRMED_STATE_KEY, RUNTIME_STARTED_COMMAND_STATE_KEY
from ...core.ids import now_iso
from ...core.repeat_log import RepeatedFailureLog
from ...persistence.tables.daemon import ACTIVE_RUN_REQUEST_STATUSES
from ...tasks.execution import request_execution_owner
from ...persistence.events import relay_event
from ...persistence.events import relay_task_event
from ...persistence.engine import after_store_commit
from .. import config
from ..records import CommandEventMismatchError, LateOutputLeaseMismatchError
from ..state import RegistryState
from .finalization import session_already_terminal
from .reports import ReportPredecessorMissing


# A finalization that failed is retried by the reaper until it lands.
_finalization_failures = RepeatedFailureLog()


class EventIngestMixin(RegistryState):
    if TYPE_CHECKING:
        # Provided by RunCompletionMixin; declared so this mixin type-checks alone.
        def _record_generated_workspace_artifacts(
            self,
            sandbox: dict[str, Any],
            run_request: dict[str, Any],
            event: dict[str, Any],
            artifact_snapshot: dict[str, Any] | None,
            assignment: dict[str, Any] | None = None,
        ) -> None:
            ...

    def handle_event(
        self, sandbox_id: str, event: dict[str, Any], token: str | None
    ) -> None:
        self._hydrate_node(sandbox_id)
        if event.get("type") in self._STREAMED_EVENT_TYPES:
            with self.dispatch_scope([sandbox_id]):
                self._handle_event_unlocked(sandbox_id, event, token)
            return
        # Generated files are enqueued for background indexing inside the
        # terminal handler, atomically with the exit evidence (and, on the
        # durable path, the receipt). No blob upload runs under any lock.
        with self.dispatch_lock:
            self._handle_event_unlocked(sandbox_id, event, token)

    # Event types that carry streamed output. They take only the node lock and
    # may arrive replayed after their command reached a terminal status.
    _STREAMED_EVENT_TYPES = frozenset(
        {"run.output", "run.output.batch", "run.collaboration"}
    )
    _TERMINAL_EVENT_STATUSES = {
        "run.completed": "completed",
        "run.failed": "failed",
        "run.cancelled": "cancelled",
    }
    # Handler method names by event type. Any other type (``run.completed``,
    # ``run.cancelled``, ``run.failed``, or an unknown one) falls through to
    # ``_handle_run_terminal``, which treats it as a failure like it always has.
    _EVENT_HANDLERS = {
        "run.exit_unconfirmed": "_handle_run_exit_unconfirmed",
        "run.permission_requested": "_handle_run_permission_requested",
        "run.permission_withdrawn": "_handle_run_permission_withdrawn",
        "run.workspace": "_handle_run_workspace",
        "run.executing": "_handle_run_executing",
        "run.output": "_handle_run_output",
        "run.output.batch": "_handle_run_output_batch",
        "run.collaboration": "_handle_run_collaboration",
    }

    def _handle_event_unlocked(
        self, sandbox_id: str, event: dict[str, Any], token: str | None, *,
        stream_record: dict[str, Any] | None = None, stream_sequences: dict[str, int] | None = None,
    ) -> None:
        self._assert_authorized(sandbox_id, token)
        self._mark_seen(sandbox_id)
        record = stream_record if stream_record is not None else self.daemon_store.get_command(event["commandId"])
        if not record:
            self._log_no_active_command(sandbox_id, event)
            return
        if event.get("outputTruncated"):
            logger.warning(
                "Run completed but the backend refused part of its streamed output",
                sandbox_id=sandbox_id, command_id=event["commandId"], run_id=event["runId"],
            )
        late_output = (
            event["type"] in self._STREAMED_EVENT_TYPES
            and record.get("status") in {"completed", "failed", "cancelled"}
        )
        command = record["command"]
        if late_output and (record.get("nodeId") != sandbox_id or any(
            command.get(key) != event.get(key) for key in ("sessionId", "runId", "agent")
        )):
            raise CommandEventMismatchError("Late output does not match its command ownership.")
        if late_output and (not event.get("leaseId") or event["leaseId"] != record.get("leaseId")):
            raise LateOutputLeaseMismatchError(
                "Late output must match the completed command lease; retained for recovery."
            )
        if record.get("status") != "dispatched" and not late_output:
            self._handle_undispatched_command_event(sandbox_id, event, record)
            return
        active = self._active_command_entry(record)
        if not late_output:
            self.active_commands[event["commandId"]] = active
        self._assert_event_matches_active(sandbox_id, event, active)
        handler_name = self._EVENT_HANDLERS.get(event["type"], "_handle_run_terminal")
        handler = getattr(self, handler_name)
        if event["type"] not in self._STREAMED_EVENT_TYPES:
            handler(sandbox_id, command, event, late_output)
            return
        if stream_sequences is not None:
            self._apply_streamed_event(sandbox_id, command, event, late_output, stream_sequences, handler)
            return
        # Thread -> command matches admission's durable lock order. The
        # cursor and event commit together, independent of which replica
        # handles a retry. Cache only the cursor read inside this transaction.
        try:
            with self.store.mutation_scope(event["sessionId"]), self.daemon_store.output_sequence_scope(
                event["commandId"],
                lambda: self._session_output_sequences(event["sessionId"], event["runId"]),
            ) as seen:
                self._apply_streamed_event(sandbox_id, command, event, late_output, seen, handler)
        except Exception:
            self.output_sequences.pop(event["runId"], None)
            self.output_sequences_hydrated.discard(event["runId"])
            raise

    def _apply_streamed_event(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any],
        late_output: bool, seen: dict[str, int],
        handler: Callable[[str, dict[str, Any], dict[str, Any], bool], None],
    ) -> None:
        if event.get('_durableReport'):
            entries = event['entries'] if event['type'] == 'run.output.batch' else [event]
            expected = seen.get('_durable', -1) + 1
            for entry in entries:
                if entry['sequence'] < expected:
                    raise CommandEventMismatchError('Report sequence already accepted with another identity.')
                if entry['sequence'] != expected:
                    raise ReportPredecessorMissing('Report predecessor is missing or sequence conflicts.')
                expected += 1
            seen['_durable'] = expected - 1
        self.output_sequences[event["runId"]] = seen
        self.output_sequences_hydrated.add(event["runId"])
        handler(sandbox_id, command, event, late_output)

    @staticmethod
    def _log_no_active_command(sandbox_id: str, event: dict[str, Any]) -> None:
        logger.debug(
            "Daemon node event ignored: no active command",
            sandbox_id=sandbox_id,
            command_id=event["commandId"],
        )

    def _handle_undispatched_command_event(
        self, sandbox_id: str, event: dict[str, Any], record: dict[str, Any]
    ) -> None:
        """Settle a replayed terminal event for an already-finished command.

        Anything else aimed at a command that is no longer dispatched is ignored.
        """
        terminal_status = self._TERMINAL_EVENT_STATUSES.get(event["type"])
        command = record["command"]
        replay_matches = (
            record.get("nodeId") == sandbox_id
            and command.get("sessionId") == event.get("sessionId")
            and command.get("runId") == event.get("runId")
            and command.get("agent") == event.get("agent")
            and (
                not record.get("leaseId")
                or not event.get("leaseId")
                or record["leaseId"] == event["leaseId"]
            )
        )
        if (
            event["type"] == "run.cancelled"
            and record.get("status") in {"completed", "failed"}
            and replay_matches
        ):
            # Exit is already recorded. Settle the redundant stop without
            # changing the run's outcome or advancing its request a second time.
            self.daemon_store.mark_cancel_commands_completed(
                sandbox_id, event["commandId"]
            )
            return
        if not (
            terminal_status
            and record.get("status") == terminal_status
            and replay_matches
        ):
            self._log_no_active_command(sandbox_id, event)
            return
        self.active_commands.pop(event["commandId"], None)
        self.daemon_store.mark_cancel_commands_completed(
            sandbox_id, event["commandId"]
        )
        self._claim_and_advance_run_request(event)

    @staticmethod
    def _active_command_entry(record: dict[str, Any]) -> dict[str, Any]:
        command = record["command"]
        return {
            "sandboxId": record["nodeId"],
            "commandId": command["id"],
            **({"leaseId": record["leaseId"]} if record.get("leaseId") else {}),
            "sessionId": command["sessionId"],
            "runId": command["runId"],
            "agent": command["agent"],
            "taskGoal": command.get("taskGoal", ""),
            **(
                {"workspacePath": command["workspacePath"]}
                if command.get("workspacePath")
                else {}
            ),
            "startedAt": record.get("dispatchedAt", record["createdAt"]),
        }

    @staticmethod
    def _reject_event(sandbox_id: str, event: dict[str, Any], log: str, error: str) -> None:
        logger.warning(
            log,
            sandbox_id=sandbox_id,
            command_id=event["commandId"],
            run_id=event["runId"],
        )
        raise CommandEventMismatchError(error)

    def _assert_event_matches_active(
        self, sandbox_id: str, event: dict[str, Any], active: dict[str, Any]
    ) -> None:
        if (
            active["sandboxId"] != sandbox_id
            or active["runId"] != event["runId"]
            or active["sessionId"] != event["sessionId"]
        ):
            self._reject_event(
                sandbox_id,
                event,
                "Daemon node event mismatch",
                "Unauthorized daemon node event: command belongs to a different sandbox.",
            )
        if (
            active.get("leaseId")
            and (event.get("leaseId") or event["type"] == "run.executing")
            and active["leaseId"] != event.get("leaseId")
        ):
            self._reject_event(
                sandbox_id,
                event,
                "Daemon node event lease mismatch",
                "Unauthorized daemon node event: command lease does not match the active command.",
            )
        if active["agent"] != event["agent"]:
            self._reject_event(
                sandbox_id,
                event,
                "Daemon node event command metadata mismatch",
                "Unauthorized daemon node event: command metadata does not match the active command.",
            )

    def _handle_run_exit_unconfirmed(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        request_id = command.get("_runRequestId")
        if not request_id or not self.daemon_store.mark_run_request_state(
            request_id, EXIT_UNCONFIRMED_STATE_KEY
        ):
            return
        logger.warning(
            "Daemon cannot confirm a stopped run exited; it stays reserved",
            node_id=sandbox_id, command_id=event["commandId"], run_id=event["runId"],
        )

    def _handle_run_permission_requested(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        if late_output:
            return
        self._record_permission_request(sandbox_id, command, event)
        self._note_run_progress(command)

    def _handle_run_permission_withdrawn(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        if late_output:
            return
        self._withdraw_permission_request(sandbox_id, event)

    def _handle_run_workspace(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        run_request = self.daemon_store.get_run_request(command.get("_runRequestId"))
        task_id = (run_request or {}).get("taskId")
        if not (task_id and self.task_store):
            return
        waiting = {"runId": event["runId"], "sessionId": event["sessionId"]}
        blocker = event.get("blockingSessionId")
        if blocker and self._blocker_shares_workspace(blocker, event["sessionId"]):
            waiting["blockingSessionId"] = blocker
        self.task_store.append_event(
            task_id,
            relay_task_event(
                "task.workspace_wait",
                task_id,
                {
                    "runId": event["runId"],
                    "waiting": waiting if event["waiting"] else None,
                },
            ),
            execution_owner=request_execution_owner(run_request),
        )

    def _blocker_shares_workspace(self, blocker: str, session_id: str) -> bool:
        try:
            blocking_session = self.store.get_session_header(blocker)
            current_session = self.store.get_session_header(session_id)
        except (KeyError, FileNotFoundError):
            blocking_session = None
        if not blocking_session:
            return False
        return all(
            blocking_session.get(key) == current_session.get(key)
            for key in (
                "ownerUserId",
                "computerId",
                "workspaceLayout",
                "workspaceSubpath",
            )
        )

    def _handle_run_executing(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        run_request = self.daemon_store.get_run_request(command.get("_runRequestId"))
        if run_request:
            self._ensure_agent_started_for_command(run_request, command)
            if run_request.get("parentRequestId") and not late_output:
                with self.store.mutation_scope(event["sessionId"]):
                    session = self.store.get_session_header(event["sessionId"])
                    run = (session.get("workflowRuns") or [{}])[-1]
                    binding = dict(run_request["state"]["_relay_workflow_admission"])
                    binding.pop("revision")
                    if (session["status"] == "running" and not session.get("deletionRequestedAt")
                        and run.get("workflowRunId") == binding["workflowRunId"]
                        and (run.get("parallelDelivery") or {}).get(binding["assignmentId"]) == "queued"):
                        self.store.append_event(session["id"], relay_event("workflow.step_delivery", session["id"], {
                            **binding, "expectedRevision": run["revision"], "delivery": "running",
                        }), hydrate_events=False)
        self._record_handoff_delivery(command, "running")
        self._record_skipped_skills(command, event.get("skillsSkipped"))
        if not late_output:
            self._note_run_progress(command)

    def _handle_run_output(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        seen = self._output_sequences_for_run(event["sessionId"], event["runId"])
        if event["sequence"] <= seen.get(event["stream"], -1):
            return
        self.store.append_event(
            event["sessionId"],
            relay_event(
                "agent.output",
                event["sessionId"],
                {
                    "runId": event["runId"],
                    "agent": event["agent"],
                    "stream": event["stream"],
                    "text": event["text"],
                    "sequence": event["sequence"],
                },
            ),
            hydrate_events=False,
        )
        seen[event["stream"]] = event["sequence"]
        after_store_commit(self.daemon_store.engine, lambda: self._append_run_output(event["runId"], event["text"]))
        if not late_output:
            self._note_run_progress(command)

    def _handle_run_output_batch(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        seen = self._output_sequences_for_run(event["sessionId"], event["runId"])
        candidate_seen = dict(seen)
        accepted_entries: list[dict[str, Any]] = []
        for entry in event["entries"]:
            stream = entry["stream"]
            if entry["sequence"] <= candidate_seen.get(stream, -1):
                continue
            accepted_entries.append(entry)
            candidate_seen[stream] = entry["sequence"]
        if not accepted_entries:
            return
        runtime_started = bool(not late_output and command.get("reportRuntimeStartup") and event.get("runtimeStarted"))
        self.store.append_event(
            event["sessionId"],
            relay_event(
                "agent.output.batch",
                event["sessionId"],
                {
                    "runId": event["runId"],
                    "agent": event["agent"],
                    "entries": accepted_entries,
                    **({"runtimeStarted": True} if runtime_started else {}),
                },
            ),
            hydrate_events=False,
        )
        seen.update(candidate_seen)
        for entry in accepted_entries:
            after_store_commit(
                self.daemon_store.engine,
                partial(self._append_run_output, event["runId"], entry["text"]),
            )
        if not late_output:
            self._note_run_progress(command, runtime_started=runtime_started)

    def _handle_run_collaboration(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        seen = self._output_sequences_for_run(event["sessionId"], event["runId"])
        if event["sequence"] <= seen.get("collaboration", -1):
            return
        self.store.append_event(
            event["sessionId"],
            relay_event(
                "agent.collaboration",
                event["sessionId"],
                {
                    "runId": event["runId"],
                    "agent": event["agent"],
                    "sequence": event["sequence"],
                    "collaboration": event["collaboration"],
                    "collaborationScope": "assignment",
                    **(
                        {"assignmentId": command["assignmentId"]}
                        if command.get("assignmentId")
                        else {}
                    ),
                    **(
                        {"logicalAgentId": command["logicalAgentId"]}
                        if command.get("logicalAgentId")
                        else {}
                    ),
                },
            ),
            hydrate_events=False,
        )
        seen["collaboration"] = event["sequence"]
        if not late_output:
            self._note_run_progress(command)

    def _handle_run_terminal(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any], late_output: bool
    ) -> None:
        # Enqueue reported files before the exit evidence commits, so the
        # durable receipt and the pending indexing batches land in one
        # transaction: a crash after acknowledgement cannot lose a snapshot.
        self._enqueue_terminal_generated_files(sandbox_id, command, event)
        if not self._mark_command_terminal(sandbox_id, event):
            logger.debug(
                "Daemon node terminal event ignored: delivery is no longer active",
                sandbox_id=sandbox_id,
                command_id=event["commandId"],
            )
            return
        self.active_commands.pop(event["commandId"], None)
        self.daemon_store.mark_cancel_commands_completed(sandbox_id, event["commandId"])
        if event.get('_durableReport'):
            # Receipt + exit evidence form one atomic acceptance. Advancing the
            # workflow can touch other Computers and must use its own existing
            # transactions, after these node/thread/command locks are released.
            after_store_commit(self.daemon_store.engine, partial(self._finalize_durable_terminal, event))
            return
        if not self._claim_and_advance_run_request(event):
            self.clear_run_output(event["runId"])

    def _enqueue_terminal_generated_files(
        self, sandbox_id: str, command: dict[str, Any], event: dict[str, Any]
    ) -> None:
        """Enqueue a terminal event's reported files for background indexing.

        Runs inside the same transaction as the exit evidence (and, on the
        durable path, the receipt), so the snapshot bytes are durable before
        the daemon is acknowledged. A completed turn with a non-zero exit is
        left to finalization, which decides from its round result whether its
        files are deliverables (a question asked then crashed still counts).
        """
        if event["type"] not in ("run.completed", "run.failed"):
            return
        if event["type"] == "run.completed" and event.get("exitCode") != 0:
            return
        if not isinstance(event.get("generatedFiles"), list):
            return
        sandbox = self.sandboxes.get(sandbox_id)
        run_request = self.daemon_store.get_run_request(command.get("_runRequestId"))
        if (
            not sandbox
            or not run_request
            or run_request.get("status") not in ACTIVE_RUN_REQUEST_STATUSES
            or run_request.get("currentCommandId") != event["commandId"]
        ):
            return
        try:
            session = self.store.get_session_header(run_request["sessionId"])
        except KeyError:
            return
        if session_already_terminal(session):
            return
        assignments = run_request.get("assignments") or []
        index = run_request.get("currentIndex", 0)
        self._record_generated_workspace_artifacts(
            sandbox, run_request, event, None,
            assignments[index] if 0 <= index < len(assignments) else None,
        )

    def _finalize_durable_terminal(self, event: dict[str, Any]) -> None:
        with self.dispatch_lock:
            try:
                if not self._claim_and_advance_run_request(event):
                    self.clear_run_output(event['runId'])
            except Exception as error:  # noqa: BLE001 - committed exit evidence remains available to the reaper's finalization retry
                _finalization_failures.failure(
                    'Accepted terminal report awaits workflow finalization',
                    (event['commandId'], event['type'], type(error).__name__),
                    error,
                    command_id=event['commandId'], run_id=event.get('runId'),
                    session_id=event.get('sessionId'), event_type=event['type'],
                )

    def _mark_command_terminal(self, sandbox_id: str, event: dict[str, Any]) -> bool:
        """Log and persist a terminal event; any non-completed/cancelled type fails."""
        fields = {
            "sandbox_id": sandbox_id,
            "command_id": event["commandId"],
            "run_id": event["runId"],
            "agent": event["agent"],
        }
        if event["type"] == "run.completed":
            logger.info(
                "Agent run completed on daemon node",
                **fields,
                exit_code=event.get("exitCode"),
            )
            return self.daemon_store.mark_command_completed(sandbox_id, event)
        if event["type"] == "run.cancelled":
            logger.info("Agent run cancelled on daemon node", **fields)
            return self.daemon_store.mark_command_cancelled(sandbox_id, event)
        logger.warning(
            "Agent run failed on daemon node", **fields, error=event.get("error")
        )
        return self.daemon_store.mark_command_failed(sandbox_id, event)

    def _note_run_progress(self, command: dict[str, Any], *, runtime_started: bool = False) -> None:
        """Record that the command's run is still doing something.

        Streaming output is the only signal a long agent turn gives between
        dispatch and its terminal event. Without it the reaper judges every run
        by its dispatch time and cancels work that is plainly alive.
        """
        request_id = command.get("_runRequestId")
        if not isinstance(request_id, str) or not request_id:
            return
        now = time.monotonic()
        last = self._last_progress_persisted_at.get(request_id)
        if (
            not runtime_started
            and last is not None
            and now - last < config.DAEMON_RUN_PROGRESS_PERSIST_INTERVAL_SECONDS
        ):
            return
        request = self.daemon_store.get_run_request(request_id)
        # Only the run this command belongs to may extend its own deadline; a
        # late chunk from a superseded command must not revive the request.
        if not request or request.get("currentCommandId") != command["id"]:
            self._last_progress_persisted_at.pop(request_id, None)
            return
        if request.get("status") not in ACTIVE_RUN_REQUEST_STATUSES:
            self._last_progress_persisted_at.pop(request_id, None)
            return
        self._last_progress_persisted_at[request_id] = now
        patch: dict[str, Any] = {"currentProgressAt": now_iso()}
        if runtime_started:
            patch["state"] = {
                **(request.get("state") or {}),
                RUNTIME_STARTED_COMMAND_STATE_KEY: command["id"],
            }
        self.daemon_store.update_run_request(request_id, patch)

    def output_for_run(self, run_id: str) -> str:
        return "".join(self.outputs.get(run_id, []))

    def _append_run_output(self, run_id: str, text: str) -> None:
        if config.RUN_OUTPUT_BUFFER_MAX_CHARS <= 0:
            return
        chunks = self.outputs.setdefault(run_id, [])
        chunks.append(text[-config.RUN_OUTPUT_BUFFER_MAX_CHARS:])
        size = self.output_sizes.get(run_id, 0) + len(chunks[-1])
        while size > config.RUN_OUTPUT_BUFFER_MAX_CHARS and chunks:
            overflow = size - config.RUN_OUTPUT_BUFFER_MAX_CHARS
            if len(chunks[0]) <= overflow:
                size -= len(chunks.pop(0))
            else:
                chunks[0] = chunks[0][overflow:]
                size -= overflow
        self.output_sizes[run_id] = size

    def clear_run_output(self, run_id: str) -> None:
        self.outputs.pop(run_id, None)
        self.output_sizes.pop(run_id, None)
        self.output_sequences.pop(run_id, None)
        self.output_sequences_hydrated.discard(run_id)

    def _output_sequences_for_run(self, session_id: str, run_id: str) -> dict[str, int]:
        seen = self.output_sequences.setdefault(run_id, {})
        if run_id not in self.output_sequences_hydrated:
            for stream, sequence in self._session_output_sequences(
                session_id, run_id
            ).items():
                seen[stream] = max(seen.get(stream, -1), sequence)
            self.output_sequences_hydrated.add(run_id)
        return seen

    def _session_output_sequences(self, session_id: str, run_id: str) -> dict[str, int]:
        """What the log already holds for this run, aggregated by the store."""
        try:
            return self.store.run_output_sequences(session_id, run_id)
        except KeyError:
            logger.warning(
                "Failed to read session when checking output sequence",
                session_id=session_id,
                run_id=run_id,
            )
            return {}
