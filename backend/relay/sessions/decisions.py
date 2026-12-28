"""Human decisions on a thread: cancel, approve, reject, mark done, rerun,
and answers to a live run's permission prompt."""

from __future__ import annotations

from typing import Any

from loguru import logger

from ..collaboration.conversation.mailbox import discussion_event_fields
from ..core.ids import new_relay_id, now_iso
from ..core.permission_requests import (
    may_grant_always,
    open_permission_request,
    standing_grant,
    validate_answers,
)
from ..persistence.events import relay_event
from .controller_state import SessionControllerState


def _decided_by(actor_user_id: str | None) -> dict[str, str]:
    """Who made a human decision — the audit trail of every approval."""
    return {"actorUserId": actor_user_id} if actor_user_id else {}


class SessionDecisionMixin(SessionControllerState):
    def set_permission_mode(
        self, session: dict[str, Any], mode: str, *, actor_user_id: str, hydrate: bool = True,
    ) -> dict[str, Any]:
        """Record the owner's mode and settle approvals under the caller's Thread lock."""
        session_id = session["id"]
        if session.get("permissionMode") != mode:
            session = self._append(
                session_id,
                relay_event("session.permission_mode", session_id, {
                    "mode": mode, "actorUserId": actor_user_id,
                }),
                hydrate=False,
            )
            if mode == "yolo":
                for request in session.get("permissionRequests") or []:
                    if not request.get("questions"):
                        session = self._append(
                            session_id,
                            relay_event("agent.permission_resolved", session_id, {
                                "requestId": request["id"], "decision": "allow",
                                "permissionMode": "yolo", "actorUserId": actor_user_id,
                            }),
                            hydrate=False,
                        )
        return self.store.get_session(session_id) if hydrate else session

    def cancel_session(
        self, session_id: str, note: str = "Cancelled by human.",
        *, actor_user_id: str | None = None, hydrate: bool = True,
        discussion_end: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._transaction():
            return self._cancel_session(
                session_id, note, actor_user_id=actor_user_id, hydrate=hydrate, discussion_end=discussion_end,
            )

    def _cancel_session(
        self, session_id: str, note: str = "Cancelled by human.",
        *, actor_user_id: str | None = None, hydrate: bool, discussion_end: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        current = self.store.get_session_header(session_id)
        if current["status"] == "cancelled":
            return self.store.get_session(session_id) if hydrate else current
        session = self._append(
            session_id,
            relay_event(
                "human.decision",
                session_id,
                {
                    **discussion_event_fields(discussion_end),
                    "decision": {
                        "id": new_relay_id("dec"),
                        "kind": "cancel",
                        "createdAt": now_iso(),
                        "note": note,
                        **_decided_by(actor_user_id),
                    }
                },
            ),
            hydrate=hydrate,
        )
        self._update_task_status("blocked", note, {"sessionId": session_id, "code": "execution_cancelled"})
        logger.info("Session cancelled", session_id=session_id, note=note)
        return session

    def resolve_permission_request(
        self,
        session_id: str,
        request_id: str,
        decision: str,
        note: str | None = None,
        *,
        answers: Any = None,
        always: bool = False,
        hydrate: bool = True,
        actor_user_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Answer a live run's permission prompt; None when it is no longer
        open. A question prompt is allowed with `answers`, which must answer
        every question it asked (ValueError otherwise). `always` allows this
        prompt and every later one from the same agent for the same tool in
        this thread; it never answers a question."""
        if always and decision != "allow":
            raise ValueError("only allow can be always.")
        with self.store.mutation_scope(session_id):
            request = open_permission_request(self.store.get_session_header(session_id), request_id)
            if not request:
                return None
            if always and not may_grant_always(request):
                if request.get("questions"):
                    raise ValueError("a question cannot be always allowed.")
                raise ValueError("an unnamed tool cannot be always allowed.")
            checked = (
                validate_answers(request, answers)
                if decision == "allow" and request.get("questions")
                else None
            )
            logger.info(
                "Permission request answered",
                session_id=session_id,
                request_id=request_id,
                decision=decision,
                always=always,
            )
            session = self._append(
                session_id,
                relay_event(
                    "agent.permission_resolved",
                    session_id,
                    {
                        "requestId": request_id,
                        "decision": decision,
                        **({"note": note} if note else {}),
                        **({"answers": checked} if checked else {}),
                        **({"always": True} if always else {}),
                        **_decided_by(actor_user_id),
                    },
                ),
                hydrate=False,
            )
            if always:
                session = self._allow_granted_prompts(session_id, session)
            return self.store.get_session(session_id) if hydrate else session

    def _allow_granted_prompts(self, session_id: str, session: dict[str, Any]) -> dict[str, Any]:
        """A new grant also answers the prompts already waiting that it covers
        — a run may have asked twice before its person replied."""
        for request in list(session.get("permissionRequests") or []):
            if standing_grant(session, request):
                session = self._append(
                    session_id,
                    relay_event(
                        "agent.permission_resolved",
                        session_id,
                        {"requestId": request["id"], "decision": "allow", "grant": True},
                    ),
                    hydrate=False,
                )
        return session

    def record_decision(
        self,
        session_id: str,
        kind: str,
        note: str | None = None,
        target_agent: str | None = None,
        *,
        decision_id: str | None = None,
        actor_user_id: str | None = None,
        hydrate: bool = True,
    ) -> dict[str, Any]:
        with self._transaction():
            return self._record_decision(
                session_id, kind, note, target_agent, decision_id=decision_id,
                actor_user_id=actor_user_id, hydrate=hydrate,
            )

    def _record_decision(
        self,
        session_id: str,
        kind: str,
        note: str | None = None,
        target_agent: str | None = None,
        *,
        decision_id: str | None = None,
        actor_user_id: str | None = None,
        hydrate: bool,
    ) -> dict[str, Any]:
        if kind == "cancel":
            return self.cancel_session(
                session_id, note or "Cancelled by human.",
                actor_user_id=actor_user_id, hydrate=hydrate,
            )
        if decision_id:
            current = self.store.get_session_header(session_id)
            if any(
                decision.get("id") == decision_id
                for decision in current.get("decisions", [])
            ):
                return self.store.get_session(session_id) if hydrate else current
        decision = {
            "id": decision_id or new_relay_id("dec"),
            "kind": kind,
            "createdAt": now_iso(),
            **({"note": note} if note else {}),
            **({"targetAgent": target_agent} if target_agent else {}),
            **_decided_by(actor_user_id),
        }
        logger.info(
            "Human decision recorded",
            session_id=session_id,
            kind=kind,
            target_agent=target_agent,
        )
        self._append(
            session_id,
            relay_event("human.decision", session_id, {"decision": decision}),
            hydrate=False,
        )
        if kind == "approve":
            current = self.store.get_session_header(session_id)
            if current.get("status") == "running":
                return self._append(
                    session_id,
                    relay_event(
                        "session.status",
                        session_id,
                        {"status": "running", "phase": "approved"},
                    ),
                    hydrate=hydrate,
                )
            if current.get("status") == "waiting_for_human":
                # Approving a rejected turn accepts it after all. Nothing is
                # dispatched, so the thread settles instead of claiming a run.
                return self._append(
                    session_id,
                    relay_event(
                        "session.status",
                        session_id,
                        {"status": "completed", "phase": "approved"},
                    ),
                    hydrate=hydrate,
                )
            # A terminal thread keeps its status; the decision is the record.
            return self.store.get_session(session_id) if hydrate else current
        if kind == "reject":
            return self._append(
                session_id,
                relay_event(
                    "session.status",
                    session_id,
                    {
                        "status": "waiting_for_human",
                        "phase": "feedback",
                        "pendingDecision": "feedback",
                    },
                ),
                hydrate=hydrate,
            )
        if kind == "mark_done":
            return self.complete_session(
                session_id, note or "Marked done from Relay API.",
                work_outcome="accepted", accepted_by_human=True, hydrate=hydrate,
            )
        if kind == "rerun":
            return self._append(
                session_id,
                relay_event(
                    "session.status",
                    session_id,
                    {
                        "status": "running",
                        "phase": f"rerun:{target_agent}" if target_agent else "rerun",
                    },
                ),
                hydrate=hydrate,
            )
        if kind == "handoff" and target_agent:
            return self._append(
                session_id,
                relay_event(
                    "session.status",
                    session_id,
                    {
                        "status": "running",
                        "phase": f"handoff:{target_agent}",
                    },
                ),
                hydrate=hydrate,
            )
        return self.store.get_session(session_id) if hydrate else self.store.get_session_header(session_id)
