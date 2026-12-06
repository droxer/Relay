"""Receipt and report effects share the caller's thread transaction."""
from collections.abc import Iterator
from typing import Any, TYPE_CHECKING
from uuid import UUID
from contextlib import contextmanager
from sqlalchemy import delete, func, insert, literal, select, tuple_, update
from ...core.ids import new_database_id
from ..engine import store_transaction
from ..sql import names_no_uuid_row
from ..tables.daemon_reports import report_receipts
from .state import DaemonStoreState


class ReportReceiptConflict(ValueError):
    pass


def matches_report_receipt(receipt: tuple[str, str] | None, node_id: str, digest: str) -> bool:
    if receipt is None:
        return False
    if receipt != (node_id, digest):
        raise ReportReceiptConflict('Report identity already accepted with a different owner or payload.')
    return True


class ReportReceiptRows(DaemonStoreState):
    if TYPE_CHECKING:
        def mark_cancel_commands_completed(self, node_id: str, target_command_id: str) -> None: ...

    def accept_cancel_report_from_stop(
        self, node_id: str, event: dict[str, Any], report_id: str, digest: str,
        *, thread_missing: bool = False,
    ) -> bool:
        """Accept from a retained stop when its target or Thread is gone.

        A retained target must already be cancelled and its Thread missing.
        In that case the stop must have been delivered, even if later retired.
        Only the stop and its payload-bound receipt may change.
        """
        if event['type'] != 'run.cancelled':
            return False
        with self.report_ingest_scope(node_id), store_transaction(self.engine) as conn:
            if self.report_was_accepted(node_id, event['commandId'], report_id, digest):
                return True
            target_status = conn.scalar(select(self.commands.c.status).where(
                self.commands.c.id == event['commandId'],
            ).with_for_update())
            if target_status is not None and not (thread_missing and target_status == 'cancelled'):
                return False
            stop = select(self.commands.c.id).where(
                self.commands.c.node_id == node_id,
                self.commands.c.type == 'run.cancel',
                *(self.commands.c.command[key].as_string() == event[key]
                  for key in ('commandId', 'sessionId', 'runId', 'agent')),
                self.commands.c.command['targetLeaseId'].as_string() == event.get('leaseId'),
            )
            if thread_missing:
                stop = stop.where(self.commands.c.dispatched_at.is_not(None))
            if conn.scalar(stop.with_for_update().limit(1)) is None:
                return False
            self.mark_cancel_commands_completed(node_id, event['commandId'])
            conn.execute(insert(report_receipts).values(
                command_id=event['commandId'], report_id=report_id, node_id=node_id, digest=digest,
                release_token=new_database_id(),
            ))
            return True

    @contextmanager
    def report_ingest_scope(self, node_id: str) -> Iterator[None]:
        """Keep node observation ahead of thread/command locks across replicas."""
        with store_transaction(self.engine) as conn:
            conn.execute(select(self.nodes.c.id).where(self.nodes.c.id == node_id).with_for_update()).first()
            yield

    def report_was_accepted(self, node_id: str, command_id: str, report_id: str, digest: str) -> bool:
        """Authenticate a retry using its immutable, payload-bound receipt."""
        with store_transaction(self.engine) as conn:
            receipt = conn.execute(select(report_receipts.c.node_id, report_receipts.c.digest).where(
                report_receipts.c.command_id == command_id,
                report_receipts.c.report_id == report_id,
            )).first()
        return matches_report_receipt((receipt.node_id, receipt.digest) if receipt else None, node_id, digest)

    def report_receipt_rows(self, keys: set[tuple[str, str]]) -> dict[tuple[str, str], tuple[str, str]]:
        keys = {key for key in keys if not names_no_uuid_row(self.engine, key[0])}
        if not keys:
            return {}
        receipts = report_receipts.c
        with store_transaction(self.engine) as conn:
            rows = {
                (command, report): (node, digest)
                for command, report, node, digest in conn.execute(
                    select(receipts.command_id, receipts.report_id, receipts.node_id, receipts.digest)
                    .where(tuple_(receipts.command_id, receipts.report_id).in_(keys))
                )
            }
        if self.engine.dialect.name == "postgresql":
            return {key: row for key in keys if (row := rows.get((str(UUID(key[0])), key[1]))) is not None}
        return rows

    def report_release_tokens(
        self, node_id: str, identities: set[tuple[str, str, str]],
    ) -> dict[tuple[str, str], str]:
        """Return proof for the exact accepted payloads, in one bounded lookup."""
        if self.engine.dialect.name == "postgresql":
            identities = {
                (str(UUID(command)), report, digest)
                for command, report, digest in identities if not names_no_uuid_row(self.engine, command)
            }
        if not identities:
            return {}
        receipts = report_receipts.c
        with store_transaction(self.engine) as conn:
            rows = conn.execute(
                select(receipts.command_id, receipts.report_id, receipts.digest, receipts.release_token)
                .where(receipts.node_id == node_id,
                       tuple_(receipts.command_id, receipts.report_id, receipts.digest).in_(identities))
            ).all()
            tokens = {}
            for command, report, digest, token in rows:
                if token is None:
                    # Only pending replays can request a token from a pre-upgrade receipt.
                    generation = literal(new_database_id(), type_=receipts.release_token.type)
                    token = conn.scalar(update(report_receipts).where(
                        receipts.node_id == node_id, receipts.command_id == command,
                        receipts.report_id == report, receipts.digest == digest,
                    ).values(release_token=func.coalesce(receipts.release_token, generation))
                        .returning(receipts.release_token))
                if token is not None:
                    tokens[(report, digest)] = token
            return tokens

    def release_report_receipts(self, node_id: str, releases: set[tuple[str, str, str]]) -> None:
        receipts = report_receipts.c
        with store_transaction(self.engine) as conn:
            conn.execute(delete(report_receipts).where(
                receipts.node_id == node_id,
                tuple_(receipts.command_id, receipts.report_id, receipts.release_token).in_(releases),
            ))

    def save_report_receipts(self, node_id: str, command_id: str, accepted: dict[str, str]) -> None:
        if accepted:
            with store_transaction(self.engine) as conn:
                conn.execute(insert(report_receipts).values([
                    {"command_id": command_id, "report_id": report, "node_id": node_id, "digest": digest,
                     "release_token": new_database_id()}
                    for report, digest in accepted.items()
                ]))

    @contextmanager
    def report_receipt_scope(self, node_id: str, command_id: str, report_id: str, digest: str) -> Iterator[bool]:
        with store_transaction(self.engine) as conn:
            # Thread lock precedes command lock, as in output_sequence_scope.
            command = conn.execute(select(self.commands.c.id).where(self.commands.c.id == command_id).with_for_update()).first()
            if self.report_was_accepted(node_id, command_id, report_id, digest):
                yield False
                return
            if command is None:
                raise ReportReceiptConflict('Report names an unknown command.')
            yield True
            conn.execute(insert(report_receipts).values(
                command_id=command_id, report_id=report_id, node_id=node_id, digest=digest,
                release_token=new_database_id(),
            ))
