"""Authenticated, transactional acceptance of write-ahead daemon reports."""
from typing import Any, TYPE_CHECKING
from contextlib import ExitStack, contextmanager
from collections.abc import Iterator
from dataclasses import dataclass, field
from ...core.daemon_records import TERMINAL_DAEMON_STATUSES
from ...persistence.daemon.output import command_output_sequences
from ...persistence.daemon.reports import ReportReceiptConflict, matches_report_receipt
from ..records import CommandEventMismatchError, LateOutputLeaseMismatchError
from ..state import RegistryState


class ReportPredecessorMissing(ValueError):
    pass


@dataclass
class LockedReportStream:
    receipts: dict[str, tuple[str, str]]
    record: dict[str, Any] | None = None
    sequences: dict[str, int] | None = None
    missing_thread: bool = False
    accepted: dict[str, str] = field(default_factory=dict)


class DurableReportMixin(RegistryState):
    if TYPE_CHECKING:
        def _handle_event_unlocked(
            self, sandbox_id: str, event: dict[str, Any], token: str | None, *,
            stream_record: dict[str, Any] | None = None, stream_sequences: dict[str, int] | None = None,
        ) -> None: ...

        def _session_output_sequences(self, session_id: str, run_id: str) -> dict[str, int]: ...

    @contextmanager
    def report_stream_scope(
        self, sandbox_id: str, token: str | None, session_id: str, command_id: str, report_ids: set[str],
    ) -> Iterator[LockedReportStream]:
        self._hydrate_node(sandbox_id)
        with self.dispatch_scope([sandbox_id]):
            self._assert_authorized(sandbox_id, token)
            with self.daemon_store.report_ingest_scope(sandbox_id), ExitStack() as stack:
                # Another replica may have committed receipts since the batch
                # was classified. Read them again after taking the node lock.
                receipts = self.daemon_store.report_receipt_rows({(command_id, report) for report in report_ids})
                stream = LockedReportStream({report: value for (_, report), value in receipts.items()})
                if report_ids - stream.receipts.keys():
                    try:
                        stack.enter_context(self.report_session_scope(session_id))
                    except CommandEventMismatchError:
                        stream.missing_thread = True
                    if not stream.missing_thread:
                        stream.record = self.daemon_store.lock_report_stream_command(sandbox_id, session_id, command_id)
                yield stream
                if stream.accepted and stream.record is not None and stream.sequences is not None:
                    self.daemon_store.save_output_sequences(command_id, stream.record["command"], stream.sequences)
                self.daemon_store.save_report_receipts(sandbox_id, command_id, stream.accepted)

    @contextmanager
    def report_session_scope(self, session_id: str) -> Iterator[None]:
        """Missing thread history is a terminal conflict, not a retryable fault."""
        with ExitStack() as stack:
            try:
                stack.enter_context(self.store.mutation_scope(session_id))
            except KeyError as error:
                raise CommandEventMismatchError('Report thread no longer exists.') from error
            # Do not translate KeyErrors from processing: those remain retryable.
            yield

    def settle_acknowledged_stop(self, sandbox_id: str, event: dict[str, Any]) -> None:
        """Close stops aimed at a run whose cancellation Relay already holds.

        A daemon answers a stop for a run it no longer executes by reporting it
        cancelled again, under the original report identity. That replay is
        acknowledged from its receipt, so without this the newer stop stays
        leased and is redelivered every lease period for as long as it exists.
        """
        if event['type'] == 'run.cancelled':
            self.daemon_store.mark_cancel_commands_completed(sandbox_id, event['commandId'])

    def handle_durable_report(
        self, sandbox_id: str, event: dict[str, Any], token: str | None, report_id: str, digest: str,
        stream: LockedReportStream | None = None,
    ) -> None:
        if stream is not None:
            try:
                self._handle_report_in_stream(sandbox_id, event, token, report_id, digest, stream)
            except ReportReceiptConflict as error:
                raise CommandEventMismatchError(str(error)) from error
            return
        self._hydrate_node(sandbox_id)
        streamed = event['type'] in {'run.output', 'run.output.batch', 'run.collaboration'}
        try:
            with ExitStack() as stack:
                if not streamed:
                    stack.enter_context(self.dispatch_lock)
                # Hold the local node lock before any database row locks.
                # Otherwise a heartbeat can hold it while waiting for our
                # command row, as our liveness update waits for the local lock.
                stack.enter_context(self.dispatch_scope([sandbox_id]))
                self._assert_authorized(sandbox_id, token)
                # The wire digest binds the original envelope. A previously
                # accepted identity needs no command or session history, but
                # must still match this authenticated node and exact payload.
                if self.daemon_store.report_was_accepted(sandbox_id, event['commandId'], report_id, digest):
                    self.settle_acknowledged_stop(sandbox_id, event)
                    return
                record = self.daemon_store.get_command(event['commandId'])
                if not record:
                    if self.daemon_store.accept_cancel_report_from_stop(sandbox_id, event, report_id, digest):
                        return
                    raise CommandEventMismatchError('Report names an unknown command.')
                self._assert_report_command_matches(sandbox_id, event, record, streamed=streamed)
                # A redundant stop for an already-finished run only settles
                # the stop command. Its thread may have been deleted meanwhile;
                # the authenticated command and exact lease remain authority.
                redundant_stop = event['type'] == 'run.cancelled' and record['status'] in {'completed', 'failed'}
                with self.daemon_store.report_ingest_scope(sandbox_id), ExitStack() as scope:
                    if not redundant_stop:
                        try:
                            scope.enter_context(self.report_session_scope(event['sessionId']))
                        except CommandEventMismatchError:
                            if self.daemon_store.accept_cancel_report_from_stop(
                                sandbox_id, event, report_id, digest, thread_missing=True,
                            ):
                                return
                            raise
                    with self.daemon_store.report_receipt_scope(sandbox_id, event['commandId'], report_id, digest) as apply:
                        if apply:
                            self._handle_event_unlocked(sandbox_id, {**event, '_durableReport': True}, token)
        except ReportReceiptConflict as error:
            raise CommandEventMismatchError(str(error)) from error

    def _handle_report_in_stream(
        self, sandbox_id: str, event: dict[str, Any], token: str | None, report_id: str, digest: str,
        stream: LockedReportStream,
    ) -> None:
        if matches_report_receipt(stream.receipts.get(report_id), sandbox_id, digest):
            return
        if stream.missing_thread:
            raise CommandEventMismatchError('Report thread no longer exists.')
        if stream.record is None:
            raise CommandEventMismatchError('Report names an unknown command or does not match its command ownership.')
        self._assert_report_command_matches(sandbox_id, event, stream.record, streamed=True)
        if stream.sequences is None and (
            stream.record["status"] == "dispatched" or stream.record["status"] in TERMINAL_DAEMON_STATUSES
        ):
            stream.sequences = command_output_sequences(
                stream.record["command"], lambda: self._session_output_sequences(event["sessionId"], event["runId"]),
            )
        self._handle_event_unlocked(
            sandbox_id, {**event, '_durableReport': True}, token,
            stream_record=stream.record, stream_sequences=stream.sequences,
        )
        stream.receipts[report_id] = (sandbox_id, digest)
        stream.accepted[report_id] = digest

    @staticmethod
    def _assert_report_command_matches(
        sandbox_id: str, event: dict[str, Any], record: dict[str, Any], *, streamed: bool,
    ) -> None:
        command = record['command']
        if record['nodeId'] != sandbox_id or any(command.get(key) != event.get(key) for key in ('sessionId', 'runId', 'agent')):
            raise CommandEventMismatchError('Report does not match its command ownership.')
        if record.get('leaseId') != event.get('leaseId'):
            if streamed and record['status'] in TERMINAL_DAEMON_STATUSES:
                raise LateOutputLeaseMismatchError('Late output must match the completed command lease; retained for recovery.')
            raise CommandEventMismatchError('Report does not match its command ownership.')
