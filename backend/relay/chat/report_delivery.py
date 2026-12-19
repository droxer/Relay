"""Proactive private sends. Never turn an ambiguous acknowledgement into a duplicate."""
from typing import Any

import httpx

from . import feishu, telegram
from .formatting import Message


async def send(settings: dict[str, Any], target: dict[str, str], body: str, key: str) -> tuple[str, str | None]:
    message = Message()
    title, _, rest = body.partition("\n")
    text, _, link = rest.rpartition("\n")
    message.add(title, "bold")
    message.add("\n" + text)
    if link.startswith(("https://", "http://")):
        message.add("\nView in Relay", href=link)
    provider = target["provider"]
    sending = False
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            if provider == "telegram":
                token = settings["secrets"]["botToken"]
                payload = {"chat_id": int(target["conversationId"]), **telegram.message_payload(message),
                           "link_preview_options": {"is_disabled": True}}
                sending = True
                response = await client.post(f"https://api.telegram.org/bot{token}/sendMessage", json=payload)
            else:
                token = await feishu.access_token(client, settings)
                kind, content = feishu.message_payload(message)
                sending = True
                response = await client.post(
                    f"{feishu.BASE}/im/v1/messages?receive_id_type=chat_id",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"receive_id": target["conversationId"], "msg_type": kind, "content": content, "uuid": key},
                )
            response.raise_for_status()
            result = response.json()
            if provider == "telegram" and result.get("ok") is True:
                return "delivered", str(result["result"]["message_id"])
            if provider == "feishu" and result.get("code") == 0:
                return "delivered", str(result["data"]["message_id"])
            return "failed", None
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 429:
            return "retrying", None
        if exc.response.status_code >= 500:
            return ("uncertain" if sending else "retrying"), None
        return "failed", None
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
        return "retrying", None
    except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError):
        return ("uncertain" if sending else "failed"), None
