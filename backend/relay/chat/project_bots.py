"""Active channel connections available to a Project owner."""

from ..persistence.chat.store import DatabaseChatIntegrationStore


def choices(store: DatabaseChatIntegrationStore, owner: str, provider: str) -> list[dict[str, str]]:
    return [
        {"id": item["id"], "name": item["displayName"]}
        for item in store.list_integrations(owner)
        if item["provider"] == provider
        and (provider != "telegram" or item["config"].get("delivery") == "relay")
        and item["status"] == "active"
        and any(link["userId"] == owner for link in item["identityLinks"])
    ]
