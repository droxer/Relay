"""Telegram Bot API transport for private Project Bot messages."""

import hmac
from typing import Any

import httpx

from .formatting import Message
from .messages import clip


def verified(settings: dict[str, Any], header: str) -> bool:
    expected = settings["secrets"].get("webhookSecret")
    return bool(
        settings["provider"] == "telegram"
        and settings["config"].get("delivery") == "relay"
        and expected
        and hmac.compare_digest(header.encode(), expected.encode())
    )


def direct_message(body: dict[str, Any], integration_id: str) -> dict[str, str] | None:
    try:
        message = body["message"]
        sender, chat = message["from"], message["chat"]
        if (
            chat["type"] != "private"
            or sender["is_bot"] is not False
            or sender["id"] != chat["id"]
            or not isinstance(message["text"], str)
            or not message["text"].strip()
            or any(type(value) is not int or value <= 0 for value in (sender["id"], message["message_id"]))
        ):
            return None
        return {
            "provider": "telegram",
            "integrationId": integration_id,
            "externalUserId": str(sender["id"]),
            "conversationId": str(chat["id"]),
            "messageId": str(message["message_id"]),
            "text": message["text"],
            **({"replyTo": str(message["reply_to_message"]["message_id"])}
               if isinstance(message.get("reply_to_message"), dict) and message["reply_to_message"].get("message_id") else {}),
        }
    except KeyError, TypeError:
        return None


def message_payload(value: str | Message) -> dict[str, Any]:
    message = Message(value) if isinstance(value, str) else value
    text = clip(message.text, 4096, "…\nRead the full answer in Relay.")
    payload: dict[str, Any] = {"text": text}
    if not message.spans or text != message.text:
        return payload
    offsets = [0]
    for char in text:
        offsets.append(offsets[-1] + (2 if ord(char) > 0xFFFF else 1))
    entities = []
    for span in message.spans:
        end = span.start + len(text[span.start:span.end].rstrip())
        if end == span.start:
            continue
        bounds = {"offset": offsets[span.start], "length": offsets[end] - offsets[span.start]}
        if span.href:
            entities.append({"type": "text_link", "url": span.href, **bounds})
        for style in span.styles:
            entities.append({"type": "code" if style == "command" else style, **bounds})
    if entities:
        payload["entities"] = entities[:100]
    return payload


async def reply(settings: dict[str, Any], data: dict[str, str], text: str | Message) -> None:
    token = settings["secrets"]["botToken"]
    async with httpx.AsyncClient(timeout=10) as client:
        response = await client.post(
            f"https://api.telegram.org/bot{token}/sendMessage",
            json={
                "chat_id": int(data["conversationId"]),
                **message_payload(text),
                "reply_parameters": {"message_id": int(data["messageId"]), "allow_sending_without_reply": True},
            },
        )
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, dict) or payload.get("ok") is not True:
            raise ValueError("Telegram rejected the reply.")
