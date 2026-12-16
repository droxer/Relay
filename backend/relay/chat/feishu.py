"""Feishu custom-app callbacks and text replies."""

import hashlib
import hmac
import json
import re
from typing import Any

import httpx

from ..persistence.chat.store import DatabaseChatIntegrationStore

BASE = "https://open.feishu.cn/open-apis"


def choices(store: DatabaseChatIntegrationStore, owner: str) -> list[dict[str, str]]:
    return [
        {"id": item["id"], "name": item["displayName"]}
        for item in store.list_integrations()
        if item["provider"] == "feishu"
        and item["status"] == "active"
        and any(link["userId"] == owner for link in item["identityLinks"])
    ]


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
        return data
    except KeyError, ValueError, TypeError:
        return None


async def reply(settings: dict[str, Any], message_id: str, text: str) -> None:
    if len(text) > 5000:
        text = text[:4950] + "…\nRead the full answer in Relay."
    async with httpx.AsyncClient(timeout=10) as client:
        auth = await client.post(
            f"{BASE}/auth/v3/tenant_access_token/internal",
            json={
                "app_id": settings["config"]["appId"],
                "app_secret": settings["secrets"]["appSecret"],
            },
        )
        auth.raise_for_status()
        token = auth.json()["tenant_access_token"]
        response = await client.post(
            f"{BASE}/im/v1/messages/{message_id}/reply",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "msg_type": "text",
                "content": json.dumps({"text": text}, ensure_ascii=False),
                "uuid": hashlib.sha256(message_id.encode()).hexdigest()[:32],
            },
        )
        response.raise_for_status()
        if response.json().get("code") != 0:
            raise ValueError("Feishu rejected the reply.")
