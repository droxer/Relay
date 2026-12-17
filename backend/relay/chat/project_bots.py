"""Active channel connections available to a Project owner."""

from typing import Any

from ..persistence.chat.store import DatabaseChatIntegrationStore

CHANNEL_PROVIDERS = ("feishu", "telegram")


def integration_field(provider: str) -> str:
    return f"{provider}IntegrationId"


def channel_is_eligible(item: dict[str, Any], owner: str) -> bool:
    provider = item.get("provider")
    return bool(
        provider in CHANNEL_PROVIDERS
        and (provider != "telegram" or item.get("config", {}).get("delivery") == "relay")
        and item.get("status") == "active"
        and any(link["userId"] == owner for link in item.get("identityLinks", ()))
    )


def bound_project_summary(project: dict[str, Any]) -> dict[str, str]:
    return {
        "id": project["id"],
        "name": project["name"],
        "botName": str(project.get("botName") or ""),
    }


def bound_projects_by_channel(
    project_store: Any, owner: str, provider: str,
) -> dict[str, dict[str, str]]:
    field = integration_field(provider)
    bound: dict[str, dict[str, str]] = {}
    for project in project_store.list_projects(owner):
        integration_id = project.get(field)
        if isinstance(integration_id, str) and integration_id:
            bound[integration_id] = bound_project_summary(project)
    return bound


def find_conflicting_project(
    project_store: Any,
    owner: str,
    provider: str,
    integration_id: str,
    *,
    exclude_project_id: str | None = None,
) -> dict[str, Any] | None:
    field = integration_field(provider)
    for project in project_store.list_projects(owner):
        if project["id"] != exclude_project_id and project.get(field) == integration_id:
            return project
    return None


def choices(
    store: DatabaseChatIntegrationStore,
    owner: str,
    provider: str,
    *,
    project_store: Any = None,
) -> list[dict[str, Any]]:
    bound = bound_projects_by_channel(project_store, owner, provider) if project_store is not None else {}
    return [
        {
            "id": item["id"],
            "name": item["displayName"],
            **({"boundProject": bound.get(item["id"])} if project_store is not None else {}),
        }
        for item in store.list_integrations(owner)
        if item["provider"] == provider and channel_is_eligible(item, owner)
    ]
