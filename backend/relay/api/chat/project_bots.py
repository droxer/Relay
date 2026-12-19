"""Receive a private message and address only the linked owner's opted-in Project Bot."""

import asyncio
from typing import Any

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from loguru import logger
from starlette.concurrency import run_in_threadpool

from ...chat import feishu, telegram
from ...chat.formatting import Message, assistant_message
from ...chat.messages import bot_menu, parse_answers, permission_message, reply_parts
from ...collaboration.errors import CollaborationError
from ...collaboration.models import MessageIntent
from ...collaboration.service import CollaborationConductor
from ...core.permission_requests import is_permission_request_id, open_permission_request
from ...persistence.reporting.history import reply_context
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
        return ctx.chat_store.callback_settings(integration_id)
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
    if command not in ("/id", "/link"):
        if identity := ctx.chat_store.resolve_identity(data):
            tasks.add_task(deliver, ctx, settings, data, identity["userId"])
            return {}
        if command.lower() not in ("/start", "/help"):
            return {}
    channel = ctx.chat_store.get_integration(integration_id)
    if channel["status"] == "disabled" or channel["tenantId"] not in (None, data.get("tenantId")):
        return {}
    if command == "/link":
        answer = ctx.chat_store.channel_link_code(data, settings)
    elif command == "/id":
        field = "user_id" if data["provider"] == "telegram" else "open_id"
        answer = f"{field} = {data['externalUserId']}\nchat_id = {data['conversationId']}"
    else:
        answer = (
            "Send /link to get a private code. Paste it into Link account in Relay within 10 minutes. "
            "Keep the code private."
        )
    tasks.add_task(send, settings, data, answer)
    return {}


def enabled(project: dict[str, Any], data: dict[str, str]) -> bool:
    return bool(
        project.get(data["provider"] + "IntegrationId") == data["integrationId"]
        and project.get("botAgent")
        and project["botAgent"]["id"] == project.get("managerAgentId") == project.get("botAgentId")
        and not project_work_error(project)
    )


def conversation_key(data: dict[str, str], bot: str) -> dict[str, str]:
    # Native bindings already include integration and sender in their thread ID.
    key: dict[str, str] = {
        field: data[field] for field in ("provider", "tenantId", "conversationId", "messageId") if field in data
    }
    return {**key, "threadId": f"{data['integrationId']}/{bot}/{data['externalUserId']}"}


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


def authorized(
    ctx: AppContext, settings: dict[str, Any], data: dict[str, str], owner: str,
    project: dict[str, Any] | None = None, thread: str | None = None, prompt_id: str | None = None,
) -> bool:
    """Refresh access after background scheduling, lock waits and daemon polling."""
    identity = ctx.chat_store.resolve_identity(data)
    if not identity or identity["userId"] != owner or not user_record(ctx.auth_store, owner):
        return False
    if ctx.chat_store.connection_settings(data["integrationId"]) != settings:
        return False
    if project is None:
        return True
    current = ctx.project_store.get_project(project["id"])
    if not current or current["ownerUserId"] != owner or not enabled(current, data):
        return False
    bot = project["botAgentId"]
    if current["botAgentId"] != bot:
        return False
    if thread is None:
        return True
    binding = ctx.chat_store.get_conversation_session(conversation_key(data, bot))
    if not binding or binding["ownerUserId"] != owner or binding["sessionId"] != thread:
        return False
    session = ctx.session_store.get_session_header(thread)
    return active_conversation(session, current) and (
        prompt_id is None or open_permission_request(session, prompt_id) is not None
    )


def decide(
    ctx: AppContext, project: dict[str, Any], data: dict[str, str], parts: list[str], settings: dict[str, Any]
) -> str | Message:
    command, bot, request_id, *response = parts
    owner = project["ownerUserId"]
    binding = ctx.chat_store.get_conversation_session(conversation_key(data, bot))
    if not binding or binding["ownerUserId"] != owner or not is_permission_request_id(request_id):
        return CLOSED
    thread = binding["sessionId"]
    with ctx.session_store.mutation_scope(thread):
        if not authorized(ctx, settings, data, owner, project, thread):
            return CLOSED
        session = ctx.session_store.get_session_header(thread)
        prompt = open_permission_request(session, request_id)
        if not active_conversation(session, project) or not prompt or prompt.get("logicalAgentId") != bot:
            return CLOSED
        answers = None
        if command in ("/answer", "/pick"):
            if not (questions := prompt.get("questions")):
                return permission_message(project, prompt, "This request needs an allow or deny command.")
            try:
                answers = parse_answers(questions, response[0] if response else "", numbered=command == "/pick")
            except ValueError as error:
                return permission_message(project, prompt, str(error))
        elif response:
            return permission_message(project, prompt, "Copy only the command line, without extra text.")
        elif command == "/allow" and prompt.get("questions"):
            return permission_message(project, prompt, "Answer the questions or deny this request.")
        decision = "deny" if command == "/deny" else "allow"
        try:
            result = SessionController(ctx.session_store).resolve_permission_request(
                thread, request_id, decision, answers=answers, actor_user_id=owner,
            )
        except ValueError:
            return "Invalid answer. Check the Project Conversation in Relay."
        if result is None:
            return CLOSED
        bot_name = project["botName"]
        if decision == "deny":
            return f"Denied. This request from @{bot_name} is closed."
        if answers:
            return f"Answer sent. @{bot_name} can continue."
        return f"Allowed once. @{bot_name} can use {prompt['toolName'].splitlines()[0]} for this request."


async def ask(
    ctx: AppContext, project: dict[str, Any], data: dict[str, str], text: str, settings: dict[str, Any]
) -> None:
    bot = project["botAgentId"]
    key = conversation_key(data, bot)
    async with ctx.chat_store.provider_operation(data["provider"] + "/" + key["threadId"]):
        if not await run_in_threadpool(authorized, ctx, settings, data, project["ownerUserId"], project):
            return
        thread = await run_in_threadpool(conversation, ctx, project, key)
        if data.get("replyTo"):
            reference = await run_in_threadpool(reply_context, ctx, project, data, thread)
            if reference:
                text = f"[Reply to {reference}]\n{text}"
            else:
                text = "[Quoted message could not be matched. Ask which report if ambiguous.]\n" + text
        intent = MessageIntent(
            thread, text, address_agent_ids=(bot,), idempotency_key=data["provider"] + "-" + data["messageId"]
        )
        result = await CollaborationConductor(ctx).submit(
            intent, {"userId": project["ownerUserId"], "isAdmin": False}, hydrate=False
        )
    answer = await wait_for_reply(ctx, project, data, settings, thread, result["messageRunRequestId"])
    message = Message(answer) if isinstance(answer, str) else answer
    for part in reply_parts(message, data["provider"]):
        if not await checked_reply(ctx, settings, data, project["ownerUserId"], part, project, thread):
            break


async def wait_for_reply(
    ctx: AppContext, project: dict[str, Any], data: dict[str, str], settings: dict[str, Any],
    thread: str, request_id: str,
) -> str | Message:
    bot = project["botAgentId"]
    attempts: dict[str, int] = {}
    max_attempts = 3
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
                                return await run_in_threadpool(assistant_message, answer)
                    break
            status = {
                "failed": "The run failed.",
                "cancelled": "The run was cancelled.",
            }.get(delivery["status"], "The run finished without a text reply.")
            return f"@{project['botName']} · {status} Check the Project Conversation in Relay."
        if delivery and delivery.get("currentCommandId"):
            pending = await run_in_threadpool(ctx.session_store.pending_permissions, thread)
            for prompt in pending:
                if attempts.get(prompt["id"], 0) >= max_attempts or prompt.get("logicalAgentId") != bot:
                    continue
                request = await run_in_threadpool(ctx.daemon_store.get_run_request, request_id)
                if request and request["sessionId"] == thread and request.get("currentRunId") == prompt["runId"]:
                    sent = await checked_reply(
                        ctx, settings, data, project["ownerUserId"], permission_message(project, prompt),
                        project, thread, prompt["id"],
                    )
                    attempts[prompt["id"]] = max_attempts if sent else attempts.get(prompt["id"], 0) + 1
        await asyncio.sleep(2)
    return f"@{project['botName']} hasn’t replied yet. Follow the Project Conversation in Relay for updates."


async def deliver(ctx: AppContext, settings: dict[str, Any], data: dict[str, str], owner: str) -> None:
    if not await run_in_threadpool(authorized, ctx, settings, data, owner):
        return
    projects = [p for p in await run_in_threadpool(ctx.project_store.list_projects, owner) if enabled(p, data)]
    text = data["text"].strip()
    if text.lower() in ("/start", "/help"):
        await checked_reply(ctx, settings, data, owner, bot_menu(projects), None)
        return
    if not projects:
        return
    matches = projects
    if text.startswith("@"):
        matches = []
        for candidate in projects:
            address = "@" + candidate["botName"]
            if text.startswith(address) and text[len(address):len(address) + 1].isspace():
                matches.append(candidate)
        if len(matches) == 1:
            text = text.removeprefix("@" + matches[0]["botName"]).strip()
    parts = text.split(maxsplit=3)
    decision = bool(parts) and parts[0].lower() in ("/allow", "/deny", "/answer", "/pick")
    if decision:
        parts[0] = parts[0].lower()
        matches = [p for p in matches if len(parts) >= 3 and p["botAgentId"] == parts[1]]
    project = None
    answer: str | Message
    if decision and len(parts) < 3:
        answer = "Copy the full command line from the permission request, including both IDs."
    elif decision and len(matches) != 1:
        answer = CLOSED
    elif len(matches) != 1 or not text:
        answer = bot_menu(projects)
    else:
        project = matches[0]
        try:
            if decision:
                answer = await run_in_threadpool(decide, ctx, project, data, parts, settings)
            else:
                await ask(ctx, project, data, text, settings)
                return
        except ChatOperationInProgress, CollaborationError, ManagerError, KeyError:
            answer = "Could not reach the Project Bot. Check Relay and try again."
    await checked_reply(ctx, settings, data, owner, answer, project)


async def checked_reply(
    ctx: AppContext, settings: dict[str, Any], data: dict[str, str], owner: str,
    answer: str | Message, project: dict[str, Any] | None,
    thread: str | None = None, prompt_id: str | None = None,
) -> bool:
    if not await run_in_threadpool(authorized, ctx, settings, data, owner, project, thread, prompt_id):
        return False
    return await send(settings, data, answer)


async def send(settings: dict[str, Any], data: dict[str, str], answer: str | Message) -> bool:
    try:
        if data["provider"] == "telegram":
            await telegram.reply(settings, data, answer)
        else:
            await feishu.reply(settings, data["messageId"], answer)
        return True
    except httpx.HTTPError, KeyError, ValueError:
        logger.warning("Channel reply failed for integration {}", data["integrationId"])
        return False
