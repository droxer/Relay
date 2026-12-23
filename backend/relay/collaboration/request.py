"""The run request a round hands the backend, carrying its manifest."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

from ..core.discussion import INDEPENDENT_LIMIT, OPEN_LIMIT, RUNTIMES
from ..core.ids import new_database_id, new_relay_id
from ..agents.delegation import delegation_candidates
from ..core.project_roles import project_member_ids
from ..sessions.handoff_context import capture_handoff_context
from ..security.actor import Actor
from .errors import CollaborationError
from .intake import _PreparedRound
from .delegation import compile_delegation
from .manifest import compile_assignment_work_graph, create_round_manifest
from .models import (
    COLLABORATION_FINGERPRINT_STATE_KEY,
    COLLABORATION_MANIFEST_STATE_KEY,
)
from .state import ConductorState


class RoundRequestMixin(ConductorState):
    def _round_request(
        self,
        intent: _PreparedRound,
        actor: Actor,
        fingerprint: str,
        *,
        session: dict[str, Any] | None,
        task_goal: str,
        resolved: list[dict[str, Any]],
        team_id: str | None,
        team_snapshot: dict[str, Any] | None,
        project_snapshot: dict[str, Any] | None,
        required_node_id: str | None,
        is_recovery: bool,
        answered_task: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """The run request handed to the backend, carrying the round manifest."""
        collaboration_id = new_relay_id("col")
        round_id = new_relay_id("round")
        task_id, scope_fields = self._round_work_scope(
            intent, session, is_recovery, answered_task
        )
        if task_id and project_snapshot and intent.project_setup is None:
            project = self.ctx.project_store.get_project(project_snapshot["projectId"])
            if any(item["agentId"] == project.get("botAgentId") for item in resolved):
                raise CollaborationError("project_bot_cannot_take_tasks", status=400)
            if any(item["agentId"] not in project_member_ids(project) for item in resolved):
                raise CollaborationError("project_agent_not_member", status=400)
        candidates = []
        if (
            len(resolved) == 1 and not team_snapshot and intent.mode == "action" and not is_recovery
            and intent.project_setup is None and not (project_snapshot or {}).get("collaborationStyle")
        ):
            project = self.ctx.project_store.get_project(project_snapshot["projectId"]) if project_snapshot else None
            if project_snapshot and not project:
                raise CollaborationError("project_unavailable")
            candidates = delegation_candidates(self.ctx, resolved[0], project=project)
        if intent.delegate_agent_id:
            if not candidates:
                raise CollaborationError("delegation_unavailable", "This round cannot delegate to the selected agent.")
            planned, receipt = compile_delegation(resolved, 0, {
                "agentId": intent.delegate_agent_id, "objective": intent.task_goal,
                "acceptanceCriteria": ["Address the requested objective and report any blockers."],
                "expectedOutputs": ["Return the result with evidence for the requester to verify."],
            }, candidates)
            # The person supplied the brief, so there is no initial requester turn.
            resolved = compile_assignment_work_graph(planned[1:], purpose="accomplish", team_snapshot=None)
            scope_fields = {**scope_fields, "delegation": receipt}
        elif candidates:
            scope_fields = {**scope_fields, "delegationCandidates": candidates}
        address = dict(intent.address)
        config = address.pop("deliberation", None)
        conversational = (not config and intent.purpose == "discuss" and not is_recovery
                          and len(address.get("agentIds", [])) > 1 and not intent.attachment_ids
                          and not intent.connection_grants and not task_id)
        if conversational:
            config = {"mode": "open", "conversational": True}
        if config:
            # A Team's lead may appear only as its default synthesizer.
            # Give every distinct participant a voice before assigning the moderator.
            members: dict[str, dict[str, Any]] = {}
            for item in resolved:
                members.setdefault(item["agentId"], {k: v for k, v in item.items() if k != "synthesizer"})
            config = dict(config)
            expected = config.pop("teamAgentIds", None)
            if expected is not None and (len(expected) != len(members) or set(expected) != members.keys()):
                raise CollaborationError("discussion_team_changed", status=409)
            arbiter = None if conversational else members.get(config["arbiterAgentId"])
            limit = OPEN_LIMIT if config.get("mode") == "open" else INDEPENDENT_LIMIT
            if (not conversational and not arbiter) or not 2 <= len(members) <= limit or task_id or any(
                item["executorKind"] not in RUNTIMES for item in members.values()
            ):
                raise CollaborationError("invalid_discussion_roster", status=400)
            turns = [{**item, "mode": "ask", "phase": "discussion"} for item in members.values()]
            if not conversational and config.get("mode") == "open":
                turns += [{**item, "assignmentId": new_database_id(), "discussionReply": True,
                           "workObjective": "Respond to the other participants' positions and evidence."}
                          for item in turns]
            if arbiter:
                turns.append({**arbiter, "assignmentId": new_database_id(), "mode": "ask",
                          "phase": "discussion", "synthesizer": True,
                          "workObjective": "Summarize all positions and adjudicate without execution."})
            resolved = compile_assignment_work_graph(turns, purpose="discuss", team_snapshot=team_snapshot)
            scope_fields = {**scope_fields, "deliberation": config, "participantNames": {
                key: item["agentDisplayName"] for key, item in members.items() if item.get("agentDisplayName")
            }}
        manifest = create_round_manifest(
            source=intent.source,
            purpose=intent.purpose,
            address=address,
            assignments=resolved,
            team_snapshot=team_snapshot,
            project_snapshot=project_snapshot,
            collaboration_id=collaboration_id,
            round_id=round_id,
        )
        if intent.project_setup is not None:
            # A setup draft keeps its own workflow, without the manager tools.
            manifest = {**{k: v for k, v in manifest.items() if k != "projectManager"}, "projectSetup": intent.project_setup}
        manifest.update(scope_fields)
        handoff_context = self._handoff_context(
            intent, session, fingerprint, resolved[0], task_id, round_id
        )
        if handoff_context is not None:
            manifest = {**manifest, "handoffContext": handoff_context}
        return _round_payload(
            intent,
            actor,
            fingerprint,
            task_goal=task_goal,
            resolved=resolved,
            manifest=manifest,
            required_node_id=required_node_id,
            task_id=task_id,
            team_id=team_id,
            project_snapshot=project_snapshot,
        )

    def _handoff_context(
        self,
        intent: _PreparedRound,
        session: dict[str, Any] | None,
        fingerprint: str,
        target: dict[str, Any],
        task_id: str | None,
        round_id: str,
    ) -> dict[str, Any] | None:
        if not (
            session and intent.decision and intent.decision.get("kind") == "handoff"
        ):
            return None
        prepared = self.ctx.registry.daemon_store.active_run_request_for_session_any_node(
            session["id"]
        )
        frozen_context = _frozen_handoff_context(prepared, fingerprint)
        if frozen_context:
            # Do not even revalidate newer requirement lengths or reread
            # artifact snapshots for an already accepted operation.
            return deepcopy(frozen_context)
        task = self.ctx.task_store.get_task(task_id) if task_id else None
        captured = capture_handoff_context(
            session,
            target,
            intent.decision.get("note"),
            self.ctx.session_store,
            task=task,
        )
        return {**captured, "decisionId": f"dec_{round_id}"}


def _validated_decision(
    decision: dict[str, Any], target_assignment: dict[str, Any]
) -> dict[str, Any]:
    kind = decision.get("kind")
    target_agent = decision.get("targetAgent")
    if kind not in ("rerun", "handoff"):
        raise CollaborationError(
            "decision_invalid",
            "decision requires rerun or handoff.",
            status=400,
        )
    if target_agent is not None and target_agent != target_assignment["executorKind"]:
        raise CollaborationError(
            "decision_invalid",
            "decision targetAgent does not match participant.",
            status=400,
        )
    requested_target_id = decision.get("targetAgentId")
    if requested_target_id and requested_target_id != target_assignment["agentId"]:
        raise CollaborationError(
            "decision_invalid",
            "decision targetAgentId does not match participant.",
            status=400,
        )
    return {
        "kind": kind,
        "targetAgent": target_assignment["executorKind"],
        "targetAgentId": target_assignment["agentId"],
        **(
            {"note": decision["note"]}
            if isinstance(decision.get("note"), str) and decision["note"].strip()
            else {}
        ),
        **({"resume": True} if kind == "rerun" and decision.get("resume") is True else {}),
    }


def _frozen_handoff_context(
    prepared: dict[str, Any] | None, fingerprint: str
) -> dict[str, Any] | None:
    """The handoff context an already accepted retry of this request froze."""
    prepared_state = (prepared or {}).get("state") or {}
    frozen_context = (
        prepared_state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
    ).get("handoffContext")
    if (
        prepared
        and prepared.get("status") == "prepared"
        and prepared_state.get(COLLABORATION_FINGERPRINT_STATE_KEY) == fingerprint
        and frozen_context
    ):
        return frozen_context
    return None


def _round_payload(
    intent: _PreparedRound,
    actor: Actor,
    fingerprint: str,
    *,
    task_goal: str,
    resolved: list[dict[str, Any]],
    manifest: dict[str, Any],
    required_node_id: str | None,
    task_id: str | None,
    team_id: str | None,
    project_snapshot: dict[str, Any] | None,
) -> dict[str, Any]:
    parsed: dict[str, Any] = {
        "taskGoal": task_goal,
        "assignments": resolved,
        "actorUserId": actor["userId"],
        "actorIsAdmin": actor["isAdmin"],
        "agentFirst": True,
        "daemonNodeId": required_node_id or resolved[0]["daemonNodeId"],
        "collaboration": {"manifest": manifest},
        **({"sessionId": intent.session_id} if intent.session_id else {}),
        **({"taskId": task_id} if task_id is not None else {}),
        **(
            {"userMessageId": intent.user_message_id}
            if intent.user_message_id
            else {}
        ),
        "idempotencyFingerprint": fingerprint,
        **(
            {"idempotencyKey": intent.idempotency_key}
            if intent.idempotency_key
            else {}
        ),
        **({"teamId": team_id} if team_id else {}),
        **(
            {
                "projectId": project_snapshot["projectId"],
                "workspaceLayout": "project",
                "workspaceSubpath": project_snapshot["workspaceSubpath"],
            }
            if project_snapshot
            else {}
        ),
    }
    if not intent.decision:
        return parsed
    decision = _validated_decision(intent.decision, resolved[0])
    # The rerun target picks its runtime conversation back up; the registry
    # finds it and only resumes on a daemon that can.
    assignments = (
        [{**resolved[0], "resumeRun": True}, *resolved[1:]]
        if decision.get("resume")
        else resolved
    )
    return {**parsed, "assignments": assignments, "decision": decision}
