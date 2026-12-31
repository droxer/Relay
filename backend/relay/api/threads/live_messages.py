"""A computer's answer to a live message (`run.steered`).

Delivery moves the message to the transcript. An unavailable or failed
delivery can stop the addressed run on behalf of the Thread owner.
"""

from __future__ import annotations

from contextlib import ExitStack
from typing import Any

from ...collaboration.live_queue import record_delivered, record_unknown_delivery, release_live_message
from ...daemon_registry.records import CommandEventMismatchError
from ...tasks.supervision.guidance import settle_guidance
from ..deps import AppContext

FALLBACK_REASON = "Send queued message first."


def settle_live_message(ctx: AppContext, sandbox_id: str, event: dict[str, Any]) -> bool:
    """Settle the command and the Thread in one transaction."""
    command_id = event["commandId"]
    with (
        ctx.registry.dispatch_lock,
        ctx.registry.dispatch_scope([sandbox_id]),
        ctx.daemon_store.report_ingest_scope(sandbox_id),
        ExitStack() as stack,
    ):
        record = ctx.daemon_store.get_command(command_id)
        if record is None:
            return False
        command = record["command"]
        if (
            record.get("nodeId") != sandbox_id or command.get("type") != "run.steer"
            or command.get("commandId") != event["targetCommandId"]
            or any(command.get(key) != event.get(key) for key in ("sessionId", "runId", "agent", "messageId"))
        ):
            raise CommandEventMismatchError("Live message answer does not match its command.")
        if record.get("status") != "dispatched":
            return False
        thread_id = command["sessionId"]
        thread_exists = True
        try:
            stack.enter_context(ctx.session_store.mutation_scope(thread_id))
        except KeyError:
            # A deleted Thread has no queue to settle. Retire its command.
            thread_exists = False
        try:
            completed = ctx.daemon_store.complete_live_message_command(
                sandbox_id, command_id, lease_id=event.get("leaseId"),
            )
        except (PermissionError, ValueError) as error:
            raise CommandEventMismatchError(str(error)) from error
        if not completed or not thread_exists:
            return False
        if command.get("_guidanceTaskId"):
            settle_guidance(ctx, command, event["outcome"])
            return False
        if event["outcome"] == "delivered":
            record_delivered(ctx.session_store, thread_id, command, event["delivery"])
            return False
        if event["outcome"] == "unknown":
            record_unknown_delivery(ctx.session_store, thread_id, command_id)
            return False
        follow, stop_requested_by = release_live_message(ctx.session_store, thread_id, command_id)
        if stop_requested_by:
            ctx.backend.cancel_run(
                sandbox_id, thread_id, FALLBACK_REASON, actor_user_id=stop_requested_by,
                expected_command_id=command["commandId"], hydrate=False,
            )
        return follow
