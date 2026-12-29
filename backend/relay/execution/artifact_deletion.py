"""Drain durable artifact snapshot deletions in either background mode."""

from __future__ import annotations

from ..persistence.session.protocol import SessionStore
from ..workers.periodic import ThreadedWorker


class ArtifactDeletionWorker(ThreadedWorker):
    interval_seconds = 60

    def __init__(self, store: SessionStore, *, retention_days: int) -> None:
        super().__init__("relay-artifact-deletion")
        self.store = store
        self.retention_days = retention_days

    def tick(self) -> int:
        return self.store.purge_due_artifact_snapshots(retention_days=self.retention_days)
