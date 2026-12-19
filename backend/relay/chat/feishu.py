"""Feishu custom-app callbacks and rich-text replies."""

import hashlib
import hmac
import json
import re
from typing import Any

import httpx

from .formatting import Message
from .messages import clip


BASE = "https://open.feishu.cn/open-apis"


def verified(body: dict[str, Any], settings: dict[str, Any]) -> bool:
    expected = settings["secrets"].get("verificationToken")
    header = body if body.get("type") == "url_verification" else body.get("header")
    token = header.get("token") if isinstance(header, dict) else None
    return bool(
        settings["provider"] == "feishu"
        and expected
        and isinstance(token, str)
        and hmac.compare_digest(token.encode(), expected.encode())
    )


def direct_message(body: dict[str, Any], integration_id: str, app_id: str) -> dict[str, str] | None:
    try:
        header, event = body["header"], body["event"]
        sender, message = event["sender"], event["message"]
        if (
            header["app_id"] != app_id
            or header["event_type"] != "im.message.receive_v1"
            or sender["sender_type"] != "user"
            or message["chat_type"] != "p2p"
            or message["message_type"] != "text"
        ):
            return None
        data = {
            "provider": "feishu",
            "integrationId": integration_id,
            "tenantId": header["tenant_key"],
            "externalUserId": sender["sender_id"]["open_id"],
            "conversationId": message["chat_id"],
            "messageId": message["message_id"],
            "text": json.loads(message["content"])["text"],
        }
        if not all(isinstance(v, str) and v.strip() for v in data.values()):
            return None
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", data["messageId"]):
            return None
        if isinstance(message.get("parent_id"), str) and message["parent_id"]:
            data["replyTo"] = message["parent_id"]
        return data
    except KeyError, ValueError, TypeError:
        return None


def message_payload(value: str | Message) -> tuple[str, str]:
    message = Message(value) if isinstance(value, str) else value
    text = clip(message.text, 5000, "…\nRead the full answer in Relay.")
    if not message.spans and "<" not in text:
        return "text", json.dumps({"text": text}, ensure_ascii=False)

    rows: list[list[dict[str, Any]]] = [[]]

    def append(chunk: str, styles: tuple[str, ...] = (), href: str = "") -> None:
        if "pre" in styles or "command" in styles:
            rows[-1].append({"tag": "code_block", "text": chunk})
            return
        for index, line in enumerate(chunk.split("\n")):
            if index:
                rows.append([])
            if not line:
                continue
            element: dict[str, Any] = {"tag": "text", "text": line}
            if href:
                element.update(tag="a", href=href)
            if styles:
                names = {"strikethrough": "lineThrough", "code": "bold"}
                element["style"] = [names.get(style, style) for style in styles]
            rows[-1].append(element)

    cursor = 0
    if text == message.text:
        for span in message.spans:
            append(text[cursor:span.start])
            append(text[span.start:span.end], span.styles, span.href)
            cursor = span.end
    append(text[cursor:])
    content = [row or [{"tag": "text", "text": " "}] for row in rows]
    post = json.dumps({"en_us": {"content": content}}, ensure_ascii=False)
    if len(post.encode()) > 29000:
        post = json.dumps({"en_us": {"content": [[{"tag": "text", "text": text}]]}}, ensure_ascii=False)
    return "post", post


async def access_token(client: httpx.AsyncClient, settings: dict[str, Any]) -> str:
    auth = await client.post(
        f"{BASE}/auth/v3/tenant_access_token/internal",
        json={
            "app_id": settings["config"]["appId"],
            "app_secret": settings["secrets"]["appSecret"],
        },
    )
    auth.raise_for_status()
    payload = auth.json()
    if not isinstance(payload, dict) or payload.get("code") != 0 or not payload.get("tenant_access_token"):
        raise ValueError("Feishu rejected the app credentials.")
    token = payload["tenant_access_token"]
    return str(token)


async def reply(settings: dict[str, Any], message_id: str, text: str | Message) -> None:
    kind, content = message_payload(text)
    plain = text if isinstance(text, str) else text.text
    async with httpx.AsyncClient(timeout=10) as client:
        token = await access_token(client, settings)
        response = await client.post(
            f"{BASE}/im/v1/messages/{message_id}/reply",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "msg_type": kind,
                "content": content,
                "uuid": hashlib.sha256(f"{message_id}\0{plain}".encode()).hexdigest()[:32],
            },
        )
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict) or result.get("code") != 0:
            raise ValueError("Feishu rejected the reply.")
