"""Receive a Feishu DM and address only the linked owner's opted-in Project Bot."""

import asyncio
from typing import Any

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException
from loguru import logger
from starlette.concurrency import run_in_threadpool

from ...chat.feishu import direct_message, reply, verified
from ...collaboration.errors import CollaborationError
from ...collaboration.models import MessageIntent
from ...collaboration.service import CollaborationConductor
from ...persistence.chat.coordination import ChatOperationInProgress
from ...projects.manager import ManagerError, create_manager_conversation
from ...projects.runtime import project_work_error
from ...security.user_handles import user_record
from ..bodies import JsonBodyDep
from ..deps import AppContext, AppContextDep

router = APIRouter()


@router.post("/feishu/events/{integration_id}")
def receive(
    integration_id: str, tasks: BackgroundTasks, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    body = _request_body
    try:
        settings = ctx.chat_store.connection_settings(integration_id)
    except KeyError, ValueError:
        raise HTTPException(401, "Invalid callback.") from None
    if not verified(body, settings):
        raise HTTPException(401, "Invalid callback.")
    if body.get("type") == "url_verification":
        return {"challenge": body.get("challenge")}
    data = direct_message(body, integration_id, settings["config"].get("appId", ""))
    if not data:
        return {}
    if data["text"].strip() == "/id":
        channel = ctx.chat_store.get_integration(integration_id)
        if channel["status"] != "disabled" and channel["tenantId"] in (None, data["tenantId"]):
            tasks.add_task(
                send, settings, data, f"open_id = {data['externalUserId']}\nchat_id = {data['conversationId']}"
            )
    elif identity := ctx.chat_store.resolve_identity(data):
        tasks.add_task(deliver, ctx, settings, data, identity["userId"])
    return {}


def enabled(project: dict[str, Any], connection: str) -> bool:
    return bool(
        project.get("feishuIntegrationId") == connection
        and project.get("botAgent")
        and project["botAgent"]["id"] == project.get("managerAgentId")
        and not project_work_error(project)
    )


def conversation(ctx: AppContext, project: dict[str, Any], key: dict[str, str]) -> str:
    owner = project["ownerUserId"]
    binding = ctx.chat_store.get_conversation_session(key)
    if binding and binding["ownerUserId"] == owner:
        try:
            session = ctx.session_store.get_session_header(binding["sessionId"])
            if (
                session.get("ownerUserId") == owner
                and session.get("projectId") == project["id"]
                and not session.get("archived")
                and session.get("privateBotDiscussion")
            ):
                return str(binding["sessionId"])
        except KeyError:
            pass
    thread = create_manager_conversation(ctx, project["id"])["threadId"]
    ctx.chat_store.set_conversation_session(key, thread, owner)
    return thread


async def ask(ctx: AppContext, project: dict[str, Any], data: dict[str, str], text: str) -> str:
    bot = project["botAgentId"]
    key = {**data, "threadId": f"{data['integrationId']}/{bot}/{data['externalUserId']}"}
    async with ctx.chat_store.provider_operation("feishu/" + key["threadId"]):
        thread = await run_in_threadpool(conversation, ctx, project, key)
        intent = MessageIntent(thread, text, address_agent_ids=(bot,), idempotency_key="feishu-" + data["messageId"])
        result = await CollaborationConductor(ctx).submit(
            intent, {"userId": project["ownerUserId"], "isAdmin": False}, hydrate=False
        )
    request_id = result["messageRunRequestId"]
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
                        return str(run["agentLog"])
                    break
            return "No answer available. Check the Project Conversation in Relay."
        await asyncio.sleep(2)
    return "Still waiting for the Project Bot. Follow the conversation in Relay."


async def deliver(ctx: AppContext, settings: dict[str, Any], data: dict[str, str], owner: str) -> None:
    connection = data["integrationId"]
    if not await run_in_threadpool(user_record, ctx.auth_store, owner):
        return
    projects = [p for p in await run_in_threadpool(ctx.project_store.list_projects, owner) if enabled(p, connection)]
    if not projects:
        return
    text = data["text"].strip()
    matches = projects
    if text.startswith("@"):
        matches = [p for p in projects if text.startswith("@" + p["botName"] + " ")]
        if len(matches) == 1:
            text = text[len(matches[0]["botName"]) + 2 :].strip()
    if len(matches) != 1 or not text:
        answer = "Send @BotName followed by your message. Use unique bot names.\n" + "\n".join(
            f"@{p['botName']} ({p['name']})" for p in projects
        )
    else:
        project = matches[0]
        try:
            answer = await ask(ctx, project, data, text)
        except ChatOperationInProgress, CollaborationError, ManagerError, KeyError:
            answer = "Could not reach the Project Bot. Check Relay and try again."
        current = await run_in_threadpool(ctx.project_store.get_project, project["id"])
        if not current or not enabled(current, connection) or current["botAgentId"] != project["botAgentId"]:
            return
    identity = await run_in_threadpool(ctx.chat_store.resolve_identity, data)
    if identity and identity["userId"] == owner:
        await send(settings, data, answer)


async def send(settings: dict[str, Any], data: dict[str, str], answer: str) -> None:
    try:
        await reply(settings, data["messageId"], answer)
    except httpx.HTTPError, KeyError, ValueError:
        logger.warning("Feishu reply failed for integration {}", data["integrationId"])
