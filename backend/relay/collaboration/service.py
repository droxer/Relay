from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any
from ..core.daemon_capabilities import connection_runtime_error

from starlette.concurrency import run_in_threadpool

from ..agents.routing import AgentRoutingError, resolve_session_daemon_node_id
from ..teams.dispatch import TeamDispatchError, assert_team_execution_supported
from .approval_round import ApprovalRoundMixin
from .assignments import AssignmentsMixin, _with_work_contract
from .errors import CollaborationError
from .intake import (
    _PreparedRound,
    _assert_style_allowed,
    _is_recovery_decision,
    _prepare_message,
    _prepare_recovery,
    _prepare_run,
    _request_fingerprint,
    _round_scope_ids,
    _round_task_goal,
    _scoped_idempotency_key,
)
from .models import (
    CollaborationIdempotencyError,
    MessageIntent,
    MessageReceiptUnavailableError,
    RecoveryIntent,
    RunIntent,
    project_id_for_task_handoff,
)
from .goals.admission import configure_goal
from .request import RoundRequestMixin
from .roster import RosterMixin, _room_agent_ids
from .task_scope import TaskScopeMixin
from ..security.actor import Actor
from ..core.connections import ConnectionError
from ..core.project_roles import PROJECT_BOT_ADDRESS
from ..core.daemon_records import ComputerNotDispatchableError, ComputerRunCapacityError, ThreadRunActiveError
from ..core.run_request_ids import idempotent_run_request_id
from ..core.thread_attachments import IMAGE_ATTACHMENT_AGENTS
from ..core.workflow_selection import require_custom_workflow


@dataclass(frozen=True)
class _RoundDispatch:
    node_id: str
    request: dict[str, Any]
    # Approval resumes already carry their roster. Other rounds admit newly
    # addressed agents only once dispatch has succeeded.
    resolved: list[dict[str, Any]] | None = None


class CollaborationConductor(
    RosterMixin, AssignmentsMixin, TaskScopeMixin, RoundRequestMixin, ApprovalRoundMixin
):
    """Turn semantic collaboration intent into one durable, auditable round.

    Daemon delivery remains behind ``ctx.backend`` during the compatibility
    migration. Callers no longer need to resolve a room into assignments.
    """

    def __init__(self, ctx: Any):
        self.ctx = ctx

    async def submit(
        self, intent: MessageIntent | RecoveryIntent | RunIntent, actor: Actor, *, hydrate: bool = True,
        message_fingerprint: str | None = None,
    ) -> dict[str, Any]:
        prepared = self._prepare(intent)
        fingerprint = _request_fingerprint(prepared)
        if prepared.idempotency_key:
            prepared = replace(
                prepared,
                idempotency_key=_scoped_idempotency_key(
                    actor["userId"],
                    prepared.session_id,
                    prepared.idempotency_key,
                ),
            )
        message_receipt = None
        if prepared.idempotency_key and (
            isinstance(intent, MessageIntent)
            or isinstance(intent, RunIntent) and not intent.session_id and not intent.decision
        ):
            message_receipt = {"fingerprint": fingerprint}
            if message_fingerprint is not None:
                message_receipt["inputFingerprint"] = message_fingerprint
        try:
            if prepared.idempotency_key:
                existing = await run_in_threadpool(
                    self.ctx.backend.idempotent_run,
                    prepared.idempotency_key,
                    actor["userId"],
                    actor_is_admin=False,
                    expected_fingerprint=fingerprint,
                    hydrate=hydrate,
                    message_thread_id=prepared.session_id,
                    message_fingerprint=message_fingerprint,
                    read_message_receipt=message_receipt is not None,
                    message_user_id=prepared.user_message_id,
                )
                if existing:
                    return self._with_message_ack(existing, prepared.idempotency_key if message_receipt else None)
            elif prepared.session_id:
                existing = await run_in_threadpool(
                    self.ctx.backend.idempotent_session_run,
                    prepared.session_id,
                    actor["userId"],
                    actor_is_admin=False,
                    expected_fingerprint=fingerprint,
                    hydrate=hydrate,
                )
                if existing:
                    return existing
            dispatched = await self._submit_prepared(prepared, actor, fingerprint, hydrate=hydrate, message_receipt=message_receipt)
            return self._with_message_ack(dispatched, prepared.idempotency_key if message_receipt else None)
        except TeamDispatchError as error:
            raise CollaborationError(error.code) from error
        except (AgentRoutingError, ComputerNotDispatchableError) as error:
            raise CollaborationError(error.code, str(error)) from error
        except ThreadRunActiveError as error:
            raise CollaborationError("thread_run_active", str(error)) from error
        except ComputerRunCapacityError as error:
            if error.thread_active:
                raise CollaborationError("thread_run_active", "This thread already has an active run.") from error
            raise CollaborationError("capacity_exhausted", str(error)) from error
        except PermissionError as error:
            raise CollaborationError("forbidden", str(error), status=403) from error
        except CollaborationIdempotencyError as error:
            raise CollaborationError("idempotency_conflict", str(error)) from error
        except MessageReceiptUnavailableError as error:
            raise CollaborationError("message_receipt_unavailable", str(error)) from error
        except CollaborationError:
            raise
        except ValueError as error:
            raise CollaborationError("collaboration_conflict", str(error)) from error

    async def replay_message(
        self, intent: MessageIntent, actor: Actor, *, hydrate: bool, has_mention: bool,
    ) -> tuple[dict[str, Any] | None, str]:
        prepared = _prepare_message(intent)
        fingerprint = _request_fingerprint(prepared)
        if not prepared.idempotency_key:
            return None, fingerprint
        key = _scoped_idempotency_key(actor["userId"], intent.thread_id, prepared.idempotency_key)
        try:
            session = await run_in_threadpool(
                self.ctx.backend.idempotent_run, key, actor["userId"], hydrate=hydrate,
                message_thread_id=intent.thread_id, message_fingerprint=fingerprint,
                receipt_only=True,
            )
            if session is None and has_mention and not intent.address_team_id:
                # Rolling upgrades still have run requests with the resolved
                # address and semantic fingerprint, but no input receipt.
                address = await run_in_threadpool(self.ctx.backend.legacy_message_address, key, intent.thread_id)
                frozen = tuple((address or {}).get("agentIds", ()))
                if frozen and (not intent.address_agent_ids or set(intent.address_agent_ids) == set(frozen)):
                    resolved = _prepare_message(replace(intent, address_agent_ids=frozen))
                    session = await run_in_threadpool(
                        self.ctx.backend.idempotent_run, key, actor["userId"], hydrate=hydrate,
                        expected_fingerprint=_request_fingerprint(resolved),
                    )
        except CollaborationIdempotencyError as error:
            raise CollaborationError("idempotency_conflict", str(error)) from error
        except PermissionError as error:
            raise CollaborationError("forbidden", str(error), status=403) from error
        except ValueError as error:
            raise CollaborationError("collaboration_conflict", str(error)) from error
        return (self._with_message_ack(session, key) if session else None), fingerprint

    @staticmethod
    def _with_message_ack(session: dict[str, Any], key: str | None) -> dict[str, Any]:
        return {**session, "messageRunRequestId": idempotent_run_request_id(key)} if key else session

    @staticmethod
    def _prepare(
        intent: MessageIntent | RecoveryIntent | RunIntent,
    ) -> _PreparedRound:
        if isinstance(intent, MessageIntent):
            return _prepare_message(intent)
        if isinstance(intent, RecoveryIntent):
            return _prepare_recovery(intent)
        return _prepare_run(intent)

    async def _submit_prepared(
        self, intent: _PreparedRound, actor: Actor, fingerprint: str, *, hydrate: bool,
        message_receipt: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        dispatch = await run_in_threadpool(self._prepare_dispatch, intent, actor, fingerprint)
        request = dispatch.request if hydrate else {**dispatch.request, "_hydrateSession": False}
        if message_receipt:
            request = {**request, "messageReceipt": message_receipt}
        dispatched = await self.ctx.backend.run(dispatch.node_id, request)
        manifest = (dispatch.request.get("collaboration") or {}).get("manifest") or {}
        if dispatch.resolved is None or project_id_for_task_handoff(manifest, dispatch.request.get("taskId")):
            return dispatched
        return await run_in_threadpool(
            self._admit_addressed_agents, dispatched, dispatch.resolved, actor, hydrate=hydrate,
        )

    def _prepare_dispatch(
        self, intent: _PreparedRound, actor: Actor, fingerprint: str
    ) -> _RoundDispatch:
        """Resolve persisted state on one worker before asynchronous dispatch."""
        session = self._session_for_actor(
            intent.session_id, actor, handoff=(intent.decision or {}).get("kind") == "handoff",
        )
        if ((intent.decision or {}).get("kind") == "rerun"
                and ((session or {}).get("collaborationRounds") or [{}])[-1].get("deliberation")):
            raise CollaborationError("discussion_retry_requires_new_message", status=409)
        if intent.goal_mode is not None and (intent.question_id or intent.approve or intent.review_revision):
            raise CollaborationError("goal_mode_conflict", status=400)
        # Guard before approval/recovery and before retargeting can erase Team scope.
        team_ids = {intent.requested_team_id, intent.address_team_id, (session or {}).get("teamId")}
        task_id = intent.task_id or (session or {}).get("taskId")
        if task_id:
            task = self.ctx.task_store.get_task(task_id)
            team_ids.add(task.get("assignedTeamId"))
        for team_id in team_ids:
            if team_id:
                assert_team_execution_supported(self.ctx.team_store.get_team(team_id))
        session = self._backfill_runtime_affinity(session)
        answered_task = (
            self._assert_current_question(session, intent.question_id)
            if intent.question_id
            else None
        )
        if session and answered_task:
            resumed = self._approval_round(
                intent, actor, fingerprint, session=session, task=answered_task
            )
            if resumed is not None:
                resumed = self._with_images(intent, actor, session, resumed, self.ctx.registry.monitor_nodes())
                return _RoundDispatch(resumed["daemonNodeId"], resumed)
            # The composer tags every reply with the open question. A direct
            # @Project Bot request asks for help without taking over the Task.
            if session.get("projectId") and intent.address.get("agentIds") == [PROJECT_BOT_ADDRESS]:
                intent = replace(
                    intent, purpose="discuss", mode="ask", question_id=None,
                    raw_assignments=[{"agentId": PROJECT_BOT_ADDRESS, "mode": "ask"}],
                )
                answered_task = None
        elif intent.approve:
            raise CollaborationError(
                "approval_not_awaited", "An approval names the wait it answers."
            )
        if intent.review_revision is not None:
            answered_task = self._reviewed_delivery(session, intent, actor["userId"])
        task_goal = _round_task_goal(intent, session)
        team_id, project_id = _round_scope_ids(intent, session)
        is_recovery = _is_recovery_decision(intent.decision)
        # A plain reply can resume a Task just like a question-ID reply. Resolve
        # it before choosing the Project roster so both paths use the same Task.
        if (project_id and session and intent.source == "message" and intent.purpose == "accomplish"
                and not is_recovery and answered_task is None):
            answered_task = self._awaiting_task(session)
        round_team_id = self._round_team_id(
            team_id,
            intent.address_team_id,
            intent.raw_assignments,
            retargetable=intent.source == "message",
        )
        _assert_style_allowed(intent, round_team_id)
        if intent.style is not None and intent.style != "solo":
            try:
                require_custom_workflow(f"preset:{intent.style}")
            except ValueError as error:
                raise CollaborationError(str(error)) from error
        daemon_nodes = self.ctx.registry.monitor_nodes()
        roster = self._round_roster(
            intent,
            session,
            actor,
            team_id=team_id,
            project_id=project_id,
            round_team_id=round_team_id,
            is_recovery=is_recovery,
            answered_task=answered_task,
            daemon_nodes=daemon_nodes,
        )
        required_node_id = self._required_node_id(intent, session, daemon_nodes)
        if intent.source == "message" and session and (current_node := resolve_session_daemon_node_id(session, daemon_nodes)):
            self._assert_addressed_agents_on_node(
                roster.raw_assignments,
                _room_agent_ids(session),
                current_node,
                daemon_nodes,
                project=roster.project,
            )
        team_snapshot = _with_work_contract(
            roster.team_snapshot, intent, is_recovery, len(roster.raw_assignments)
        )
        resolved = self._resolve_round_assignments(
            intent,
            actor,
            session,
            roster,
            round_team_id=round_team_id,
            team_snapshot=team_snapshot,
            daemon_nodes=daemon_nodes,
            required_node_id=required_node_id,
        )
        parsed = self._round_request(
            intent,
            actor,
            fingerprint,
            session=session,
            task_goal=task_goal,
            resolved=resolved,
            team_id=team_id,
            team_snapshot=team_snapshot,
            project_snapshot=roster.project_snapshot,
            required_node_id=required_node_id,
            is_recovery=is_recovery,
            answered_task=answered_task,
        )
        if intent.goal_mode is not None:
            configure_goal(parsed, intent, daemon_nodes, self.ctx.org_settings_store.get_settings())
        parsed = self._with_images(intent, actor, session, parsed, daemon_nodes)
        return _RoundDispatch(resolved[0]["daemonNodeId"], parsed, resolved)

    def _session_for_actor(
        self, session_id: str | None, actor: Actor, *, handoff: bool = False,
    ) -> dict[str, Any] | None:
        if not session_id:
            return None
        try:
            event_types = ("session.created", "user.message")
            if handoff:
                session = self.ctx.session_store.get_session_for_handoff(session_id)
            else:
                session = self.ctx.session_store.get_session_with_events(session_id, event_types)
        except KeyError as error:
            raise CollaborationError("thread_not_found", status=404) from error
        if not session.get("id"):
            raise CollaborationError("thread_not_found", status=404)
        if (
            session.get("ownerUserId") != actor["userId"]
        ):
            raise CollaborationError("thread_forbidden", status=403)
        return session

    def _with_images(
        self, intent: _PreparedRound, actor: Actor, session: dict[str, Any] | None,
        parsed: dict[str, Any], daemon_nodes: list[dict[str, Any]],
    ) -> dict[str, Any]:
        connection_fields = {}
        if intent.connection_grants is not None:
            if session or intent.task_id:
                raise CollaborationError("connection_existing_work", "Edit Connections on the existing work.", status=409)
            if not self.ctx.connections:
                raise CollaborationError("connections_not_configured", status=503)
            try:
                normalized_grants = self.ctx.connections.validate_grants(actor["userId"], intent.connection_grants)
            except ConnectionError as error:
                raise CollaborationError(error.code, status=error.status) from error
            if normalized_grants:
                for assignment in parsed["assignments"]:
                    connection_node = next((n for n in daemon_nodes if n["id"] == assignment["daemonNodeId"]), {})
                    reason = connection_runtime_error(connection_node, assignment["executorKind"])
                    if reason:
                        raise CollaborationError(reason, "Check the Computer and its runtime for Connections.", status=409)
            connection_fields = {"connectionGrants": normalized_grants}
        message_images = self.ctx.session_store.resolve_attachments(
            intent.attachment_ids, actor["userId"], intent.session_id
        )
        # A new runtime conversation and a handoff still need the most recent
        # visual context. Only explicitly attached images appear on this message.
        images = message_images
        if not images and session:
            images = next((event["attachments"] for event in reversed(session.get("events", []))
                           if event.get("type") in ("user.message", "session.created") and event.get("attachments")), [])
        if images:
            for assignment in parsed["assignments"]:
                node: dict[str, Any] = next((node for node in daemon_nodes if node["id"] == assignment["daemonNodeId"]), {})
                if "image-attachments" not in (node.get("capabilities") or []):
                    raise CollaborationError("image_client_update_required", "Update this Computer to send images.", status=409)
                if assignment["executorKind"] not in IMAGE_ATTACHMENT_AGENTS:
                    raise CollaborationError("image_runtime_unsupported", "Image attachments currently require Codex, Claude, Google Antigravity, or Grok Build.", status=400)
        return {
            **parsed,
            **connection_fields,
            **({"attachments": images} if images else {}),
            **({"messageAttachments": message_images} if message_images else {}),
        }
