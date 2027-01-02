from __future__ import annotations

import unicodedata
from dataclasses import replace
from typing import Any

from starlette.concurrency import run_in_threadpool

from fastapi import APIRouter, HTTPException, Request
from loguru import logger

from ...core.discussion import MAX_ROUNDS, OPEN_LIMIT, OPEN_ROUNDS
from ...core.project_roles import PROJECT_BOT_ADDRESS, project_bot_id, project_member_ids
from ...core.thread_attachments import attachment_ids
from ...core.workflow_selection import requested_workflow_style
from ...collaboration.conversation.roster import valid_confirmation
from ...collaboration.queue import change_queue, queue_state
from ...collaboration.thread_queue.dispatcher import ThreadQueueDispatcher
from ...daemon_registry.dispatch.consultation import progress
from ...collaboration.models import COLLABORATION_MANIFEST_STATE_KEY, MessageIntent, RecoveryIntent
from ...collaboration.errors import CollaborationError
from ...collaboration.service import CollaborationConductor
from ...collaboration.styles import CollaborationStyleError, validate_collaboration_style
from ..deps import AppContextDep
from ..actors import get_session_header_for_actor, request_actor
from ..bodies import json_body, string_field
from ..schemas import ThreadMessageBody, openapi_body, parse_request_body
from .project_discussion import EVERYONE, everyone_address
from .lifecycle import steer_thread_queue
from .transcript import compact_mutation_snapshot

router = APIRouter()

RECOVERY_KINDS = frozenset({"rerun", "handoff"})
MODES = frozenset({"action", "ask", "review"})


def _message_mentions(
    ctx: AppContextDep, session: dict[str, Any], owner_id: str, text: str,
) -> tuple[str, ...]:
    if not text[_leading_space(text):].startswith("@"):
        return ()
    agents = ctx.agent_store.list_agents(supervisor_user_id=owner_id)
    if session.get("projectId"):
        project = ctx.project_store.get_project(session["projectId"])
        if project and project.get("botName"):
            # Keep the role in queued messages. Resolve it against the roster at admission.
            agents = [*agents, {"id": PROJECT_BOT_ADDRESS, "displayName": project["botName"]}]
    return _leading_mention_agent_ids(text, agents)


def _leading_mention_agent_ids(
    text: str, agents: list[dict[str, Any]]
) -> tuple[str, ...]:
    """Resolve the leading ``@Display Name`` run without failing open.

    Browser addressing metadata is authoritative when there is no textual
    mention. A leading mention is also durable user intent, though, and older or
    partially loaded clients may omit the metadata. Resolve that intent here
    so a named mention cannot silently address the room.

    The grammar mirrors ``parseMentions`` in ``web/src/lib/mentions.ts`` line
    for line: only horizontal whitespace may precede the run, and a bare ``@``
    that no word follows is prose, not a failed mention. Anything the composer
    sends must resolve here, or the user gets a 400 for a message their own
    client told them was fine.
    """
    candidates = [
        agent
        for agent in agents
        if not agent.get("deletedAt")
        and agent.get("enabled", True)
        and isinstance(agent.get("displayName"), str)
        and agent["displayName"]
    ]
    cursor = _leading_space(text)
    addressed: list[str] = []
    while text.startswith("@", cursor):
        rest = text[cursor + 1 :]
        matches = [
            agent
            for agent in candidates
            if _names_the_agent(rest, agent["displayName"])
        ]
        if not matches:
            if not rest[:1].strip():
                # "@ still here" is a message that opens with an at sign, the
                # same reading the composer takes. Stop scanning, address
                # nobody, and let the round go to the room.
                break
            raise HTTPException(
                400,
                {
                    "code": "message_address_required",
                    "message": "A leading mention must name an available agent.",
                },
            )
        longest = max(len(agent["displayName"]) for agent in matches)
        best = [agent for agent in matches if len(agent["displayName"]) == longest]
        if len(best) != 1:
            raise HTTPException(
                400,
                {
                    "code": "message_address_ambiguous",
                    "message": "A leading mention must identify exactly one agent.",
                },
            )
        selected = best[0]
        addressed.append(selected["id"])
        cursor += 1 + len(selected["displayName"])
        cursor += _leading_space(text[cursor:])
    return tuple(dict.fromkeys(addressed))


def _names_the_agent(rest: str, display_name: str) -> bool:
    # `str.lower`, not `str.casefold`: the composer compares with JavaScript's
    # `toLowerCase`, and casefold would resolve names the browser would not.
    lowered = rest.lower()
    name = display_name.lower()
    return lowered == name or lowered.startswith((f"{name} ", f"{name}\n"))


def _leading_space(text: str) -> int:
    """Match JavaScript's ``/^[^\\S\\n]*/`` cursor movement exactly."""
    cursor = 0
    while cursor < len(text) and _is_javascript_non_newline_space(text[cursor]):
        cursor += 1
    return cursor


def _is_javascript_non_newline_space(character: str) -> bool:
    if character == "\n":
        return False
    return (
        character in "\t\v\f\r \u00a0\ufeff\u2028\u2029"
        or unicodedata.category(character) == "Zs"
    )


@router.post(
    "/threads/{thread_id}/messages",
    status_code=202,
    openapi_extra=openapi_body(ThreadMessageBody),
)
async def submit_thread_message(
    thread_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    # Parsed after the actor, so an anonymous caller is refused before its body.
    body = await parse_request_body(request, ThreadMessageBody)
    try:
        images = attachment_ids(body.attachment_ids)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    text = body.message_text()
    purpose = body.purpose()
    session = await run_in_threadpool(get_session_header_for_actor, ctx.session_store, thread_id, actor)
    try:
        style = requested_workflow_style(body.workflow_id, body.style)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    if style is not None:
        try:
            style = validate_collaboration_style(style, "style")
        except CollaborationStyleError as error:
            raise HTTPException(400, {"code": "style_invalid", "message": str(error)}) from error
    compact = request.query_params.get("view") == "compact"
    config = body.deliberation
    if isinstance(config, dict) and set(config) == {"summaryOfRoundId"}:
        if (not isinstance(config["summaryOfRoundId"], str) or not config["summaryOfRoundId"].strip()
                or purpose != "discuss" or images or body.answered_question_id() or body.approve
                or session.get("taskId") or style or body.delegate_agent_id or body.address_team_id
                or len(body.supplied_address_agent_ids()) != 1):
            raise HTTPException(400, "Invalid discussion summary request.")
    elif config is not None and (
        not isinstance(config, dict) or set(config) - {"teamAgentIds"} not in (
            {"arbiterAgentId", "maxRounds"}, {"arbiterAgentId", "maxRounds", "mode"},
        )
        or ("teamAgentIds" in config and (
            not body.address_team_id or not isinstance(config["teamAgentIds"], list)
            or not all(isinstance(item, str) for item in config["teamAgentIds"])
        ))
        or config.get("mode", "independent") not in ("open", "independent")
        or (config.get("mode") == "open" and config["maxRounds"] != OPEN_ROUNDS)
        or not isinstance(config["arbiterAgentId"], str)
        or type(config["maxRounds"]) is not int or not 1 <= config["maxRounds"] <= MAX_ROUNDS
        or purpose != "discuss" or images or body.answered_question_id() or body.approve
        or session.get("taskId") or style or body.delegate_agent_id
    ):
        raise HTTPException(400, "Invalid discussion settings.")
    intent = MessageIntent(
        goal_mode=body.goal_mode,
        deliberation=config,
        confirmed_discussion_ids=body.confirmed_discussion_ids,
        thread_id=thread_id,
        text=text,
        attachment_ids=images,
        purpose=purpose,  # type: ignore[arg-type]
        delegate_agent_id=body.delegate_agent_id,
        address_agent_ids=body.supplied_address_agent_ids(),
        address_team_id=body.address_team_id or None,
        idempotency_key=body.idempotency_key or None,
        user_message_id=body.user_message_id or None,
        style=style,
        question_id=body.answered_question_id(),
        review_revision=body.review_revision,
        approve=body.approve is True,
    )
    conductor = CollaborationConductor(ctx)
    try:
        leading_text = text[_leading_space(text):]
        replay, fingerprint = await conductor.replay_message(
            intent, actor, hydrate=not compact,
            has_mention=leading_text.startswith("@") and bool(leading_text[1:2].strip()),
        )
        if replay is None:
            mention_owner_id = session["ownerUserId"] if actor["isAdmin"] else actor["userId"]
            mentioned = () if config else await run_in_threadpool(_message_mentions, ctx, session, mention_owner_id, text)
            if EVERYONE in intent.address_agent_ids:
                if (intent.address_agent_ids != (EVERYONE,) or mentioned or intent.purpose != "discuss"
                        or config or images or style or intent.address_team_id or intent.delegate_agent_id):
                    raise HTTPException(400, "Invite everyone with a text-only Project discussion.")
                mentioned = await run_in_threadpool(
                    everyone_address, ctx, session, actor["userId"], intent.confirmed_discussion_ids,
                )
                # Bind this selection to the roster that will be admitted. A
                # removed member must never silently become an invited guest.
                intent = replace(intent, confirmed_discussion_ids=list(mentioned))
            if intent.delegate_agent_id is not None and (
                mentioned or len(intent.address_agent_ids) != 1 or intent.purpose != "accomplish"
                or images or intent.question_id or intent.approve or style or not intent.delegate_agent_id.strip()
            ):
                raise HTTPException(400, "Delegation requires one requester, one target and a text objective.")
            resolved = replace(intent, address_agent_ids=mentioned or intent.address_agent_ids)
            if (not body.intent and len(mentioned) > 1 and not images and not style
                    and not intent.question_id and not intent.approve):
                resolved = replace(resolved, purpose="discuss")
            if resolved.address_team_id and resolved.address_agent_ids:
                raise HTTPException(400, {
                    "code": "message_address_conflict",
                    "message": "A message addresses either a team or agents, not both.",
                })
            replay = await conductor.submit(resolved, actor, hydrate=not compact, message_fingerprint=fingerprint)
        session = replay
        message_run_request_id = session.get("messageRunRequestId")
        execution = await run_in_threadpool(ctx.execution_lifecycle.status, session)
        if compact:
            session = await run_in_threadpool(compact_mutation_snapshot, ctx.session_store, session, request)
        return {
            **session, "execution": execution,
            **({"messageRunRequestId": message_run_request_id} if message_run_request_id else {}),
        }
    except CollaborationError as error:
        if error.status == 409:
            logger.info(
                "Thread message dispatch rejected",
                session_id=thread_id, message_id=body.user_message_id, status=409, reason=error.code,
            )
        raise HTTPException(
            error.status, {"code": error.code, "message": str(error)}
        ) from error


@router.post("/threads/{thread_id}/recoveries", status_code=202)
async def request_thread_recovery(
    thread_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await json_body(request)
    kind = string_field(body, "kind")
    if kind not in RECOVERY_KINDS:
        raise HTTPException(400, "kind must be rerun or handoff.")
    target_agent_id = string_field(body, "targetAgentId")
    if not target_agent_id:
        raise HTTPException(400, "targetAgentId is required.")
    mode = string_field(body, "mode") or "action"
    if mode not in MODES:
        raise HTTPException(400, "mode must be action, ask, or review.")
    compact = request.query_params.get("view") == "compact"
    try:
        session = await CollaborationConductor(ctx).submit(
            RecoveryIntent(
                thread_id=thread_id,
                kind=kind,  # type: ignore[arg-type]
                target_agent_id=target_agent_id,
                mode=mode,
                note=string_field(body, "note") or None,
                idempotency_key=string_field(body, "idempotencyKey") or None,
                resume=kind == "rerun" and body.get("resume") is True,
            ),
            actor, hydrate=not compact,
        )
        execution = await run_in_threadpool(ctx.execution_lifecycle.status, session)
        if compact:
            session = await run_in_threadpool(compact_mutation_snapshot, ctx.session_store, session, request)
        return {**session, "execution": execution}
    except CollaborationError as error:
        raise HTTPException(
            error.status, {"code": error.code, "message": str(error)}
        ) from error


@router.get("/threads/{thread_id}/queue")
def read_thread_queue(thread_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    session = get_session_header_for_actor(ctx.session_store, thread_id, actor, projection="queue")
    state = queue_state(session)
    if request.query_params.get("view") == "versioned":
        state["eventCount"] = session["eventCount"]
    return state


@router.post("/threads/{thread_id}/queue")
async def update_thread_queue(thread_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    session = await run_in_threadpool(get_session_header_for_actor, ctx.session_store, thread_id, actor)
    if session.get("ownerUserId") != actor["userId"]:
        raise HTTPException(403, "Only the thread owner may change its queue.")
    body = await json_body(request)
    action = string_field(body, "action")
    message_id = string_field(body, "id")
    message: dict[str, Any] | None = None
    if action in ("enqueue", "import", "remove", "edit", "revise", "promote", "steer", "undo_remove") and (not message_id or len(message_id) > 100):
        raise HTTPException(400, "A message ID of at most 100 characters is required.")
    if action in ("enqueue", "import", "revise"):
        text = string_field(body, "text").strip()
        if not text or len(text) > 100_000:
            raise HTTPException(400, "Message text must contain 1–100,000 characters.")
    if action == "revise":
        revision = body.get("revision")
        if type(revision) is not int or revision < 0:
            raise HTTPException(400, "A message revision is required.")
    if action in ("enqueue", "import"):
        supplied = body.get("addressAgentIds", [])
        if not isinstance(supplied, list) or not all(isinstance(item, str) and item.strip() for item in supplied):
            raise HTTPException(400, "addressAgentIds must be a list of agent ids.")
        team_id = body.get("addressTeamId")
        if team_id is not None and (not isinstance(team_id, str) or not team_id.strip()):
            raise HTTPException(400, "addressTeamId must be a team id.")
        message = {"id": message_id, "text": text}
        if supplied:
            message["addressAgentIds"] = list(dict.fromkeys(supplied))
        if team_id:
            message["addressTeamId"] = team_id

    def resolve_queued_address(incoming: dict[str, Any]) -> dict[str, Any]:
        mentioned = _message_mentions(ctx, session, actor["userId"], incoming["text"])
        addressed = mentioned or incoming.get("addressAgentIds")
        rounds = session.get("collaborationRounds") or [{}]
        plan = rounds[-1]
        if source := (plan.get("deliberation") or {}).get("summaryOfRoundId"):
            plan = next((item for item in rounds if item.get("roundId") == source), {})
        config = plan.get("deliberation") or {}
        if config.get("coordinatorAgentId") and not incoming.get("addressTeamId") and not addressed:
            # An invitation applies to one question. Further group turns require explicit recipients.
            return {**incoming, "addressAgentIds": [PROJECT_BOT_ADDRESS], "intent": "discuss"}
        if config.get("conversational") and not config.get("coordinatorAgentId") and not incoming.get("addressTeamId"):
            # Keep ordinary group chats together when the owner interjects or invites a peer.
            roster = [a["agentId"] for a in plan["assignments"]]
            addressed = list(dict.fromkeys([*roster, *(addressed or [])]))
        if addressed and len(addressed) > 1 and not incoming.get("addressTeamId"):
            if len(addressed) > OPEN_LIMIT:
                project = ctx.project_store.get_project(session["projectId"]) if session.get("projectId") else None
                if not project or not (bot := project_bot_id(project)):
                    raise HTTPException(400, "Too many Agents for a discussion.")
                ids = {bot if key == PROJECT_BOT_ADDRESS else key for key in addressed}
                if bot not in ids or not ids <= project_member_ids(project):
                    raise HTTPException(400, "Too many Agents for a discussion.")
                confirmed = body.get("confirmedDiscussionAgentIds")
                if not valid_confirmation(confirmed, ids):
                    raise HTTPException(409, "Confirm the discussion participants before sending.")
                incoming = {**incoming, "confirmedDiscussionAgentIds": confirmed}
            return {**incoming, "addressAgentIds": list(addressed), "intent": "discuss"}
        if incoming.get("addressTeamId") and addressed:
            raise HTTPException(400, "A message addresses either a team or agents, not both.")
        return {**incoming, "addressAgentIds": list(addressed)} if addressed else incoming

    try:
        if action == "revise":
            state = await run_in_threadpool(
                change_queue, ctx.session_store, thread_id, action, message_id=message_id,
                replacement=text, revision=revision,
            )
        elif action == "steer":
            state = await run_in_threadpool(steer_thread_queue, request, ctx, session, actor, message_id)
        else:
            state = await run_in_threadpool(
                change_queue, ctx.session_store, thread_id, action, message=message, message_id=message_id,
                resolve_message=resolve_queued_address if message is not None else None,
            )
    except ValueError as error:
        codes = {
            "This thread is archived or being deleted.": "queue_thread_closed",
            "The queue is full (20 messages).": "queue_full",
            "This message is being sent. Wait for it to finish.": "queue_sending",
            "This message was already changed on another device.": "queue_changed",
            "This message ID already names another message.": "idempotency_conflict",
        }
        raise HTTPException(409, {"code": codes.get(str(error), "queue_change_failed"), "message": str(error)}) from error
    latest = None
    if request.query_params.get("view") == "versioned":
        # Pair the queue and revision from one read. A newer writer can win
        # this read, which is preferable to acknowledging an already stale queue.
        try:
            latest = await run_in_threadpool(ctx.session_store.get_session_header, thread_id)
        except KeyError:
            pass
    if action in ("promote", "steer") and state.get("sendRequested"):
        ThreadQueueDispatcher(ctx).follow_requested_send(thread_id)
    return {**queue_state(latest), "eventCount": latest["eventCount"]} if latest else state


@router.get("/threads/{thread_id}/deliberations/{round_id}/progress")
def discussion_progress(thread_id: str, round_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    session = get_session_header_for_actor(ctx.session_store, thread_id, actor)
    if session.get("activeRoundId") != round_id or session.get("status") != "running":
        return {"participants": []}
    parent = ctx.daemon_store.active_run_request_for_session_any_node(thread_id)
    plan = (parent or {}).get("state", {}).get(COLLABORATION_MANIFEST_STATE_KEY) or {}
    if not parent or plan.get("roundId") != round_id or not (plan.get("deliberation") or {}).get("coordinatorAgentId"):
        return {"participants": []}
    return {"participants": progress(ctx.registry, parent)}
