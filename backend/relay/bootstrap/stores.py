"""Which store backs each aggregate, chosen from the environment once at startup.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from loguru import logger

from ..core.managed_node_policy import DEFAULT_MANAGED_NODE_PROVIDER
from ..core.storage_config import database_url_from_env
from ..persistence.account.github import DatabaseGitHubConnectionStore
from ..persistence.account.profile_images import DatabaseProfileImageStore
from ..persistence.account.waitlist import DatabaseWaitlistStore
from ..persistence.agent.placements import DatabaseAgentPlacementStore
from ..persistence.agent.store import DatabaseAgentStore
from ..persistence.automation.store import DatabaseAutomationStore
from ..persistence.blob.store import BlobStore, blob_store_from_env
from ..persistence.chat.store import DatabaseChatIntegrationStore
from ..persistence.connection.store import DatabaseConnectionStore
from ..persistence.daemon.managed_nodes import DatabaseManagedNodeStore
from ..persistence.daemon.store import DatabaseDaemonStore
from ..persistence.notification.store import DatabaseNotificationStore
from ..persistence.org.admin_tokens import DatabaseAdminTokenStore
from ..persistence.org.settings import DatabaseOrgSettingsStore
from ..persistence.project.store import DatabaseProjectStore
from ..persistence.protocols import (
    AgentPlacementStore,
    AgentStore,
    DaemonStore,
    TeamStore,
)
from ..persistence.session.store import DatabaseSessionStore
from ..persistence.skill.objects import BlobSkillObjectStore, LocalSkillObjectStore
from ..persistence.skill.store import DatabaseSkillStore
from ..persistence.task.store import DatabaseTaskStore
from ..persistence.team.store import DatabaseTeamStore
from ..security.admin_token import configure_admin_token
from ..security.auth import DatabaseAccountAuthStore

# Accounts, daemon, agent, team, placement, and chat state used to have
# file-backed twins selected by these variables. They are database-only now;
# retired file-backed JSON is no longer imported.
RETIRED_STORE_SETTINGS = (
    "RELAY_STORAGE",
    "RELAY_AUTH_STORE",
    "RELAY_DAEMON_STORE",
    "RELAY_CHAT_STORE",
)


def warn_retired_store_settings() -> None:
    for name in RETIRED_STORE_SETTINGS:
        if os.environ.get(name, "").strip():
            logger.warning(
                "{} is ignored: that state is always kept in the configured database.",
                name,
            )


@dataclass(frozen=True)
class Stores:
    """Every store the app serves from, built once per process."""

    blob: BlobStore | None
    sessions: DatabaseSessionStore
    tasks: DatabaseTaskStore
    automations: DatabaseAutomationStore
    daemon: DaemonStore
    chat: DatabaseChatIntegrationStore
    auth: DatabaseAccountAuthStore
    managed_nodes: DatabaseManagedNodeStore
    agents: AgentStore
    teams: TeamStore
    projects: DatabaseProjectStore
    skills: DatabaseSkillStore
    placements: AgentPlacementStore
    profile_images: DatabaseProfileImageStore
    org_settings: DatabaseOrgSettingsStore
    notifications: DatabaseNotificationStore
    waitlist: DatabaseWaitlistStore
    github: DatabaseGitHubConnectionStore
    connections: DatabaseConnectionStore


def build_stores(root_dir: Path, *, managed_node_provider: str = DEFAULT_MANAGED_NODE_PROVIDER) -> Stores:
    warn_retired_store_settings()
    blob = blob_store_from_env()
    # Use the very same URL as the engine cache key for every aggregate.
    # The session store creates the whole SQLite schema and backfills artifacts.
    # Chat also needs its SQLite legacy data conversions. Postgres uses Alembic.
    url = database_url_from_env(setting="database-only thread storage")
    sqlite = url.startswith("sqlite")
    sessions = DatabaseSessionStore(url, create_schema=sqlite, blob_store=blob)
    sessions.verify_schema()
    configure_admin_token(root_dir, DatabaseAdminTokenStore(url))
    tasks = DatabaseTaskStore(url, blob_store=blob)
    tasks.verify_schema()
    automations = DatabaseAutomationStore(url)
    automations.verify_schema()
    chat = DatabaseChatIntegrationStore(url, create_schema=sqlite)
    chat.verify_schema()

    local = LocalSkillObjectStore(root_dir / "skills" / "objects")
    # Retain read access to objects written before configuring blob storage.
    objects = BlobSkillObjectStore(blob, fallback=local) if blob is not None else local
    return Stores(
        blob=blob,
        sessions=sessions,
        tasks=tasks,
        automations=automations,
        daemon=DatabaseDaemonStore(url),
        chat=chat,
        auth=DatabaseAccountAuthStore(url),
        managed_nodes=DatabaseManagedNodeStore(url, default_provider=managed_node_provider),
        agents=DatabaseAgentStore(url),
        teams=DatabaseTeamStore(url),
        projects=DatabaseProjectStore(url),
        skills=DatabaseSkillStore(url, object_store=objects),
        placements=DatabaseAgentPlacementStore(url),
        profile_images=DatabaseProfileImageStore(url),
        org_settings=DatabaseOrgSettingsStore(url),
        notifications=DatabaseNotificationStore(url),
        waitlist=DatabaseWaitlistStore(url),
        github=DatabaseGitHubConnectionStore(url),
        connections=DatabaseConnectionStore(url),
    )
