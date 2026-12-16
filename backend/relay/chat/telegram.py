"""Telegram Bot API transport for private Project Bot messages."""

import hmac
from typing import Any

import httpx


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
        }
    except KeyError, TypeError:
        return None


async def reply(settings: dict[str, Any], data: dict[str, str], text: str) -> None:
    if len(text) > 4096:
        text = text[:4050] + "…\nRead the full answer in Relay."
    token = settings["secrets"]["botToken"]
    async with httpx.AsyncClient(timeout=10) as client:
        response = await client.post(
            f"https://api.telegram.org/bot{token}/sendMessage",
            json={
                "chat_id": int(data["conversationId"]),
                "text": text,
                "reply_parameters": {"message_id": int(data["messageId"]), "allow_sending_without_reply": True},
            },
        )
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, dict) or payload.get("ok") is not True:
            raise ValueError("Telegram rejected the reply.")
