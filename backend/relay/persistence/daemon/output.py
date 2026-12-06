"""Durable streamed-output cursors, committed with their thread events."""
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

from sqlalchemy import select, update

from ..engine import store_transaction
from ..sql import names_no_uuid_row
from .rows import row_to_command
from .state import DaemonStoreState

OUTPUT_SEQUENCES = "_outputSequences"


def command_output_sequences(command: dict[str, Any], initial: Callable[[], dict[str, int]]) -> dict[str, int]:
    stored = command.get(OUTPUT_SEQUENCES)
    return dict(stored) if isinstance(stored, dict) else initial()


class CommandOutputRows(DaemonStoreState):
    def lock_report_stream_command(self, node_id: str, session_id: str, command_id: str) -> dict[str, Any] | None:
        """Lock only the command owned by the already locked Computer and Thread."""
        if names_no_uuid_row(self.engine, command_id):
            return None
        commands = self.commands.c
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(self.commands).where(
                commands.id == command_id, commands.node_id == node_id,
                commands.command["sessionId"].as_string() == session_id,
            ).with_for_update()).mappings().first()
        return row_to_command(row) if row else None

    @contextmanager
    def output_sequence_scope(
        self, command_id: str, initial: Callable[[], dict[str, int]],
    ) -> Iterator[dict[str, int]]:
        """Lock after the thread row; seed old commands from retained events.

        The caller's thread transaction encloses the event append and this
        cursor update, so a failed append or commit never consumes output.
        Internal command metadata needs no wire or schema change.
        """
        with store_transaction(self.engine) as conn:
            command = conn.execute(
                select(self.commands.c.command).where(self.commands.c.id == command_id).with_for_update()
            ).scalar_one()
            seen = command_output_sequences(command, initial)
            yield seen
            self.save_output_sequences(command_id, command, seen)

    def save_output_sequences(self, command_id: str, command: dict[str, Any], seen: dict[str, int]) -> None:
        if seen != command.get(OUTPUT_SEQUENCES):
            with store_transaction(self.engine) as conn:
                conn.execute(update(self.commands).where(self.commands.c.id == command_id).values(
                    command={**command, OUTPUT_SEQUENCES: seen},
                ))
