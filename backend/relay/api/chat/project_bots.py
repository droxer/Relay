"""Receive a private message and address only the linked owner's opted-in Project Bot."""

import asyncio
from typing import Any

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from loguru import logger
from starlette.concurrency import run_in_threadpool

from ...chat import feishu, telegram
from ...collaboration.errors import CollaborationError
from ...collaboration.models import MessageIntent
from ...collaboration.service import CollaborationConductor
from ...core.permission_requests import is_permission_request_id, open_permission_request
from ...persistence.chat.coordination import ChatOperationInProgress
from ...projects.manager import ManagerError, create_manager_conversation
from ...projects.runtime import project_work_error
from ...security.user_handles import user_record
from ...sessions.bridge import extract_last_assistant_text
from ...sessions.controller import SessionController
from ..bodies import JsonBodyDep
from ..deps import AppContext, AppContextDep

router = APIRouter()


def connection(ctx: AppContext, integration_id: str) -> dict[str, Any]:
    try:
        return ctx.chat_store.connection_settings(integration_id)
    except KeyError, ValueError:
        raise HTTPException(401, "Invalid callback.") from None


@router.post("/telegram/events/{integration_id}")
def receive_telegram(
    integration_id: str, request: Request, tasks: BackgroundTasks, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    settings = connection(ctx, integration_id)
    if not telegram.verified(settings, request.headers.get("x-telegram-bot-api-secret-token", "")):
        raise HTTPException(401, "Invalid callback.")
    return accept(ctx, tasks, settings, telegram.direct_message(_request_body, integration_id))


@router.post("/feishu/events/{integration_id}")
def receive_feishu(
    integration_id: str, tasks: BackgroundTasks, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    body = _request_body
    settings = connection(ctx, integration_id)
    if not feishu.verified(body, settings):
        raise HTTPException(401, "Invalid callback.")
    if body.get("type") == "url_verification":
        return {"challenge": body.get("challenge")}
    return accept(
        ctx, tasks, settings, feishu.direct_message(body, integration_id, settings["config"].get("appId", ""))
    )


def accept(
    ctx: AppContext, tasks: BackgroundTasks, settings: dict[str, Any], data: dict[str, str] | None
) -> dict[str, Any]:
    if not data:
        return {}
    integration_id = data["integrationId"]
    command = data["text"].strip()
    if command in ("/id", "/link"):
        channel = ctx.chat_store.get_integration(integration_id)
        if channel["status"] != "disabled" and channel["tenantId"] in (None, data.get("tenantId")):
            if command == "/link":
                answer = ctx.chat_store.channel_link_code(data, settings)
            elif data["provider"] == "telegram":
                answer = f"user_id = {data['externalUserId']}\nchat_id = {data['conversationId']}"
            else:
                answer = f"open_id = {data['externalUserId']}\nchat_id = {data['conversationId']}"
            tasks.add_task(send, settings, data, answer)
    elif identity := ctx.chat_store.resolve_identity(data):
        tasks.add_task(deliver, ctx, settings, data, identity["userId"])
    return {}


def enabled(project: dict[str, Any], data: dict[str, str]) -> bool:
    return bool(
        project.get(data["provider"] + "IntegrationId") == data["integrationId"]
        and project.get("botAgent")
        and project["botAgent"]["id"] == project.get("managerAgentId")
        and not project_work_error(project)
    )


def conversation_key(data: dict[str, str], bot: str) -> dict[str, str]:
    return {**data, "threadId": f"{data['integrationId']}/{bot}/{data['externalUserId']}"}


def active_conversation(session: dict[str, Any], project: dict[str, Any]) -> bool:
    return bool(
        session.get("ownerUserId") == project["ownerUserId"]
        and session.get("projectId") == project["id"]
        and session.get("privateBotDiscussion")
        and not session.get("archived")
        and not session.get("deletionRequestedAt")
    )


def conversation(ctx: AppContext, project: dict[str, Any], key: dict[str, str]) -> str:
    owner = project["ownerUserId"]
    binding = ctx.chat_store.get_conversation_session(key)
    if binding and binding["ownerUserId"] == owner:
        try:
            session = ctx.session_store.get_session_header(binding["sessionId"])
            if active_conversation(session, project):
                return str(binding["sessionId"])
        except KeyError:
            pass
    thread = create_manager_conversation(ctx, project["id"], channel=key["provider"])["threadId"]
    ctx.chat_store.set_conversation_session(key, thread, owner)
    return thread


CLOSED = "No matching open permission request in this chat. Check the Project Conversation in Relay."


def permission_message(project: dict[str, Any], prompt: dict[str, Any]) -> str:
    target = f"{project['botAgentId']} {prompt['id']}"
    title = f"@{project['botName']} requests permission for {prompt['toolName']}"
    if questions := prompt.get("questions"):
        lines = [q["text"] + " " + ", ".join(o["label"] for o in q["options"]) for q in questions]
        detail = "\n".join(lines)
        action = f"Append one answer per line after the command.\n/answer {target}"
    else:
        detail = prompt["input"]
        action = f"/allow {target}"
    if len(detail) > 3000:
        detail = detail[:3000] + "… See Relay for more details."
    return f"{title}\n{detail}\n\n{action}\n/deny {target}"


def decide(
    ctx: AppContext, project: dict[str, Any], data: dict[str, str], parts: list[str]
) -> str:
    command, bot, request_id, *response = parts
    owner = project["ownerUserId"]
    binding = ctx.chat_store.get_conversation_session(conversation_key(data, bot))
    if not binding or binding["ownerUserId"] != owner or not is_permission_request_id(request_id):
        return CLOSED
    thread = binding["sessionId"]
    with ctx.session_store.mutation_scope(thread):
        session = ctx.session_store.get_session_header(thread)
        prompt = open_permission_request(session, request_id)
        if not active_conversation(session, project) or not prompt or prompt.get("logicalAgentId") != bot:
            return CLOSED
        answers = None
        if command == "/answer":
            questions = prompt.get("questions") or []
            lines = response[0].splitlines() if response else []
            if not questions or len(questions) != len(lines):
                return permission_message(project, prompt)
            answers = {q["id"]: [line] for q, line in zip(questions, lines, strict=True)}
        elif response or (command == "/allow" and prompt.get("questions")):
            return permission_message(project, prompt)
        decision = "deny" if command == "/deny" else "allow"
        try:
            result = SessionController(ctx.session_store).resolve_permission_request(
                thread, request_id, decision, answers=answers, actor_user_id=owner,
            )
        except ValueError:
            return "Invalid answer. Check the Project Conversation in Relay."
        if result is None:
            return CLOSED
        if decision == "deny":
            return "Denied."
        return "Answer sent." if answers else "Allowed once."


async def ask(
    ctx: AppContext, project: dict[str, Any], data: dict[str, str], text: str, settings: dict[str, Any]
) -> str:
    bot = project["botAgentId"]
    key = conversation_key(data, bot)
    async with ctx.chat_store.provider_operation(data["provider"] + "/" + key["threadId"]):
        thread = await run_in_threadpool(conversation, ctx, project, key)
        intent = MessageIntent(
            thread, text, address_agent_ids=(bot,), idempotency_key=data["provider"] + "-" + data["messageId"]
        )
        result = await CollaborationConductor(ctx).submit(
            intent, {"userId": project["ownerUserId"], "isAdmin": False}, hydrate=False
        )
    request_id = result["messageRunRequestId"]
    announced: set[str] = set()
    # Stop polling after five minutes. The daemon can still finish in Relay.
    for _ in range(150):
        delivery = await run_in_threadpool(ctx.daemon_store.get_run_request_delivery, request_id)
        if delivery and delivery["status"] in ("completed", "failed", "cancelled"):
            request = await run_in_threadpool(ctx.daemon_store.get_run_request, request_id)
            if not request or request["sessionId"] != thread:
                return "Check the Project Conversation in Relay."
            session = await run_in_threadpool(ctx.session_store.get_session, thread)
            assignments = {a["assignmentId"] for a in request["assignments"]}
            for run in reversed(session["agentRuns"]):
                if run.get("assignmentId") in assignments and run.get("logicalAgentId") == bot:
                    if run["status"] == "completed" and run.get("agentLog"):
                        # Daemon logs include stderr, tool calls and JSONL, not just the response.
                        transcript = str(run["agentLog"])
                        _, separator, stdout = transcript.partition("\nstdout:\n")
                        if separator or not transcript.startswith("["):
                            answer = extract_last_assistant_text(stdout if separator else transcript)
                            if answer:
                                return answer
                    break
            return "No answer available. Check the Project Conversation in Relay."
        if delivery and delivery.get("currentCommandId"):
            pending = await run_in_threadpool(ctx.session_store.pending_permissions, thread)
            for prompt in pending:
                if prompt["id"] in announced or prompt.get("logicalAgentId") != bot:
                    continue
                request = await run_in_threadpool(ctx.daemon_store.get_run_request, request_id)
                if request and request["sessionId"] == thread and request.get("currentRunId") == prompt["runId"]:
                    await checked_reply(
                        ctx, settings, data, project["ownerUserId"], permission_message(project, prompt), project
                    )
                    announced.add(prompt["id"])
        await asyncio.sleep(2)
    return "Still waiting for the Project Bot. Follow the conversation in Relay."


async def deliver(ctx: AppContext, settings: dict[str, Any], data: dict[str, str], owner: str) -> None:
    identity = await run_in_threadpool(ctx.chat_store.resolve_identity, data)
    if not identity or identity["userId"] != owner or not await run_in_threadpool(user_record, ctx.auth_store, owner):
        return
    projects = [p for p in await run_in_threadpool(ctx.project_store.list_projects, owner) if enabled(p, data)]
    if not projects:
        return
    text = data["text"].strip()
    matches = projects
    if text.startswith("@"):
        matches = [p for p in projects if text.startswith("@" + p["botName"] + " ")]
        if len(matches) == 1:
            text = text[len(matches[0]["botName"]) + 2 :].strip()
    parts = text.split(maxsplit=3)
    decision = bool(parts) and parts[0] in ("/allow", "/deny", "/answer")
    if decision:
        matches = [p for p in matches if len(parts) >= 3 and p["botAgentId"] == parts[1]]
    project = None
    if decision and len(matches) != 1:
        answer = CLOSED
    elif len(matches) != 1 or not text:
        answer = "Send @BotName followed by your message. Use unique bot names.\n" + "\n".join(
            f"@{p['botName']} ({p['name']})" for p in projects
        )
    else:
        project = matches[0]
        try:
            if decision:
                answer = await run_in_threadpool(decide, ctx, project, data, parts)
            else:
                answer = await ask(ctx, project, data, text, settings)
        except ChatOperationInProgress, CollaborationError, ManagerError, KeyError:
            answer = "Could not reach the Project Bot. Check Relay and try again."
    await checked_reply(ctx, settings, data, owner, answer, project)


async def checked_reply(
    ctx: AppContext, settings: dict[str, Any], data: dict[str, str], owner: str,
    answer: str, project: dict[str, Any] | None,
) -> None:
    connection = data["integrationId"]
    if project:
        current = await run_in_threadpool(ctx.project_store.get_project, project["id"])
        if not current or not enabled(current, data) or current["botAgentId"] != project["botAgentId"]:
            return
    identity = await run_in_threadpool(ctx.chat_store.resolve_identity, data)
    if identity and identity["userId"] == owner:
        current_settings = await run_in_threadpool(ctx.chat_store.connection_settings, connection)
        if current_settings == settings:
            await send(settings, data, answer)


async def send(settings: dict[str, Any], data: dict[str, str], answer: str) -> None:
    try:
        if data["provider"] == "telegram":
            await telegram.reply(settings, data, answer)
        else:
            await feishu.reply(settings, data["messageId"], answer)
    except httpx.HTTPError, KeyError, ValueError:
        logger.warning("Channel reply failed for integration {}", data["integrationId"])
