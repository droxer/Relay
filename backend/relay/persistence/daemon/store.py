from __future__ import annotations

from collections.abc import Callable
from functools import partial
from typing import Any

from sqlalchemy import insert

from ..engine import after_store_commit, create_all_tables, shared_engine, store_transaction
from ..sql import metadata as shared_metadata
from ..tables import daemon as daemon_tables
from .nodes import NodeRows
from .observations import NodeObservationRows
from .command_leases import CommandLeaseRows
from .command_outcomes import CommandOutcomeRows
from .rows import daemon_event_to_row
from .commands import CommandQueueRows
from .run_reads import DaemonRunReads
from .run_requests import RunRequestRows
from .workspace_responses import WorkspaceResponseRows
from .maintenance import DaemonRecordMaintenance
from .output import CommandOutputRows
from .reports import ReportReceiptRows
from .transport import TransportRows
from .delivery_recovery import DeliveryRecoveryRows
from .workspace_queue import WorkspaceQueueRows
from .live_messages import LiveMessageCommandRows
from ..listeners import ChangeListener



class DatabaseDaemonStore(
    NodeRows,
    NodeObservationRows,
    CommandQueueRows,
    CommandLeaseRows,
    CommandOutcomeRows,
    DaemonRunReads,
    RunRequestRows,
    WorkspaceResponseRows,
    DaemonRecordMaintenance,
    CommandOutputRows,
    ReportReceiptRows,
    TransportRows,
    DeliveryRecoveryRows,
    WorkspaceQueueRows,
    LiveMessageCommandRows,
):
    metadata = shared_metadata

    nodes = daemon_tables.nodes
    node_agents = daemon_tables.node_agents
    commands = daemon_tables.commands
    runs = daemon_tables.runs
    run_requests = daemon_tables.run_requests
    events = daemon_tables.events

    def __init__(self, database_url: str, *, create_schema: bool = False):
        self.engine = shared_engine(database_url)
        self._command_changes = ChangeListener("Daemon command")
        self._workspace_changes = ChangeListener("Workspace response")
        self._thread_queue_changes = ChangeListener("Thread queue")
        if create_schema:
            create_all_tables(self.engine)

    def set_command_listener(
        self, listener: Callable[[str], None], *, database_channel: str | None = None
    ) -> None:
        self._command_changes.attach(listener, database_channel)

    def _notify_command(self, node_id: str) -> None:
        after_store_commit(self.engine, partial(self._command_changes.fire, node_id))

    def set_workspace_listener(
        self, listener: Callable[[str], None], *, database_channel: str | None = None
    ) -> None:
        self._workspace_changes.attach(listener, database_channel)

    def _notify_workspace(self, command_id: str) -> None:
        self._workspace_changes.fire(command_id)

    def set_thread_queue_listener(
        self, listener: Callable[[str], None], *, database_channel: str
    ) -> None:
        self._thread_queue_changes.attach(listener, database_channel)

    def append_daemon_event(self, event: dict[str, Any]) -> None:
        with store_transaction(self.engine) as conn:
            self._append_daemon_event(conn, event)

    def _append_daemon_event(self, conn: Any, event: dict[str, Any]) -> None:
        conn.execute(insert(self.events).values(**daemon_event_to_row(event)))
